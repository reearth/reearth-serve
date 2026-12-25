/** Starts one runtime and its services on this machine, and talks to it. */
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Operation } from "./recorder";

export type Runtime = "node" | "workers";
type Value = string | number | null;
type Row = Record<string, Value>;

export interface Ask {
  method?: string;
  path: string;
  /** Another host than the API's own. */
  host?: string;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
}

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  bytes: number;
  lines: number;
  /** The start of the body. */
  body: Buffer;
  firstByteMs: number;
  ms: number;
}

export interface Taken { operations: Operation[]; cpuMs?: number; ms?: number; heldBytes?: number; mostBytes?: number }

const AUDIENCE = "budgets";
const HELD_REPLY = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const key = (text: string) => Buffer.from(text.padEnd(32, "-")).toString("base64");
const ring = (text: string) => JSON.stringify({ active: "k", keys: { k: key(text) } });

export interface Server {
  runtime: Runtime;
  port: number;
  inspectorPort: number;
  send(ask: Ask): Promise<Reply>;
  control<T = unknown>(name: string, options?: { query?: string; body?: Uint8Array | string; headers?: Record<string, string> }): Promise<T>;
  sql(...statements: { sql: string; args?: Value[] }[]): Promise<Row[][]>;
  /** Stores an object directly. A number stores that many zero bytes. */
  put(key: string, content: Uint8Array | number, contentType?: string, contentEncoding?: string): Promise<void>;
  /** How many objects the store holds under a prefix. */
  stored(prefix: string): Promise<number>;
  token(sub: string): Promise<string>;
  /** The workspaces of the external directory, when the runtime uses one. */
  directory?: Directory;
  stop(): Promise<void>;
}

/** Workspace IDs to the users who may write to them. */
export type Directory = Map<string, string[]>;

export async function startServer(runtime: Runtime, { inspect = false, withDirectory = false } = {}): Promise<Server> {
  const issuer = await startIssuer();
  const directory = withDirectory ? await startDirectory() : undefined;
  const [port, inspectorPort] = [await freePort(), await freePort()];
  const vars: Record<string, string> = {
    BASE_URL: `http://localhost:${port}`, ASSET_TTL_SECONDS: "86400",
    ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true", BLOB_STORAGE_ENABLED: "true",
    INTERNAL_API_SECRET: "budgets-internal", SIGNING_SECRET: "budgets".repeat(5),
    DELIVERY_TOKEN_KEYS: ring("budgets-delivery"), WEBHOOK_SECRET_KEYS: ring("budgets-webhook"),
    OIDC_ISSUER_URL: issuer.url, OIDC_AUDIENCE: AUDIENCE, ...(directory && { EXTERNAL_DIRECTORY_URL: directory.url }),
    SITE_HOST_SUFFIX: `.localhost:${port}`, SITE_REGISTRABLE_DOMAIN: "localhost", SITE_DOMAIN_IS_PUBLIC_SUFFIX: "true",
  };
  const children: ChildProcess[] = [];
  const start = async (file: string, env: Record<string, string>, execArgv: string[] = []) => {
    const child = fork(path.join(import.meta.dirname, file), {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
      execArgv: ["--import", "tsx", ...execArgv], stdio: ["ignore", process.env.PERF_LOG ? "inherit" : "ignore", "inherit", "ipc"],
    });
    children.push(child);
    const exit = once(child, "exit").then(([code]) => { throw new Error(`${file} exited with ${String(code)}`); });
    exit.catch(() => {});
    return (await Promise.race([once(child, "message"), exit]))[0] as { port: number };
  };

  let storePort = 0;
  if (runtime === "node") {
    storePort = (await start("object-store.ts", {})).port;
    await start("node-server.ts", {
      ...vars, PORT: String(port),
      OBJECT_STORE_ENDPOINT: `http://127.0.0.1:${storePort}`, OBJECT_STORE_ALLOW_HTTP: "true", OBJECT_STORE_PATH_STYLE: "true",
      OBJECT_STORE_BUCKET: "bucket", OBJECT_STORE_ACCESS_KEY_ID: "local", OBJECT_STORE_SECRET_ACCESS_KEY: "local",
    }, ["--expose-gc", "--experimental-sqlite"]);
  } else {
    const worker = { ...vars, R2_S3_ENDPOINT: "http://s3.invalid", R2_ACCESS_KEY_ID: "local", R2_SECRET_ACCESS_KEY: "local", EXTRACTION_STUCK_THRESHOLD_SECONDS: "1800" };
    await start("worker-host.ts", {
      ...worker, PORT: String(port), WORKER_VARS: Object.keys(worker).join(","), ...(inspect && { INSPECTOR_PORT: String(inspectorPort) }),
    });
  }

  const agent = new http.Agent({ keepAlive: true });
  const send = (ask: Ask) => request(agent, port, { ...ask, host: ask.host ?? `localhost:${port}` });
  const control: Server["control"] = async (name, { query = "", body, headers } = {}) => {
    const reply = await request(agent, port, { method: "POST", path: `/__perf/${name}?${query}`, body, headers, host: `localhost:${port}` }, Infinity);
    if (reply.status !== 200) throw new Error(`${name}: ${reply.status} ${reply.body.toString().slice(0, 500)}`);
    return JSON.parse(reply.body.toString()) as never;
  };

  const server: Server = {
    runtime, port, inspectorPort, send, control,
    sql: (...statements) => control("sql", { body: JSON.stringify(statements) }),
    async put(objectKey, content, contentType = "application/octet-stream", contentEncoding) {
      const virtual = typeof content === "number";
      const headers = {
        "Content-Type": contentType, ...(contentEncoding && { "Content-Encoding": contentEncoding }),
        ...(virtual && runtime === "node" && { "x-virtual-size": String(content) }),
      };
      const target = objectKey.split("/").map(encodeURIComponent).join("/");
      const reply = runtime === "node"
        ? await request(agent, storePort, { method: "PUT", path: `/bucket/${target}`, headers, body: virtual ? "" : content, host: "store" })
        : await request(agent, port, { method: "POST", path: `/__perf/put?key=${encodeURIComponent(objectKey)}`, headers, body: virtual ? undefined : content, host: `localhost:${port}` }, HELD_REPLY, virtual ? content : 0);
      if (reply.status !== 200) throw new Error(`put ${objectKey}: ${reply.status} ${reply.body.toString().slice(0, 300)}`);
    },
    async stored(prefix) {
      if (runtime === "workers") return control<number>("stored", { query: `prefix=${encodeURIComponent(prefix)}` });
      const listed = await request(agent, storePort, { path: `/bucket?list-type=2&prefix=${encodeURIComponent(prefix)}`, host: "store" });
      return listed.body.toString().split("<Contents>").length - 1;
    },
    token: (sub) => issuer.token(sub),
    directory: directory?.workspaces,
    async stop() {
      agent.destroy();
      issuer.server.close();
      directory?.server.close();
      await Promise.all(children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const gone = once(child, "exit");
        child.disconnect();
        await gone;
      }));
    },
  };
  // The first request of a process pays for module evaluation and the signing keys.
  await server.send({ path: "/api/v1/me", headers: { Authorization: `Bearer ${await server.token("warm")}` } });
  return server;
}

function request(agent: http.Agent, port: number, ask: Ask, held = HELD_REPLY, zeros = 0): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const from = performance.now();
    const body = typeof ask.body === "string" ? Buffer.from(ask.body) : ask.body;
    const req = http.request({
      agent, host: "127.0.0.1", port, method: ask.method ?? "GET", path: ask.path,
      headers: { Host: ask.host, ...ask.headers, ...(zeros || body ? { "Content-Length": zeros || body!.byteLength } : {}) },
    }, (res) => {
      const firstByteMs = performance.now() - from;
      const chunks: Buffer[] = [];
      let bytes = 0;
      let lines = 0;
      const done = () => resolve({ status: res.statusCode!, headers: res.headers, bytes, lines, body: Buffer.concat(chunks), firstByteMs, ms: performance.now() - from });
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, at + 1)) lines++;
        if (bytes <= held) chunks.push(chunk);
      });
      res.on("end", done);
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`${ask.method ?? "GET"} ${ask.path}: no answer in ${REQUEST_TIMEOUT_MS} ms`)));
    if (!zeros) return void req.end(body);
    const chunk = Buffer.alloc(1024 * 1024);
    let left = zeros;
    const more = () => {
      while (left > 0) {
        const n = Math.min(left, chunk.byteLength);
        left -= n;
        if (!req.write(chunk.subarray(0, n))) return void req.once("drain", more);
      }
      req.end();
    };
    more();
  });
}

async function startIssuer() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256", use: "sig" }] };
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url!.endsWith("jwks.json") ? jwks : { issuer: url, jwks_uri: `${url}jwks.json` }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
  const token = (sub: string) => new SignJWT({ sub, email: `${sub}@example.com`, name: sub })
    .setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(url).setAudience(AUDIENCE).setIssuedAt().setExpirationTime("2h").sign(privateKey);
  return { server, url, token };
}

/** The three routes of docs/external-directory/README.md. A user's ID is the subject of the token. */
async function startDirectory() {
  const workspaces: Directory = new Map();
  const server = http.createServer((req, res) => {
    const caller = decodeJwt(req.headers.authorization!.slice("Bearer ".length)).sub!;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      const route = `${req.method} ${req.url!.split("?")[0]}`;
      if (route === "GET /api/users/me") return void res.end(JSON.stringify({ id: caller }));
      if (route === "GET /api/workspaces") {
        const mine = [...workspaces].filter(([, users]) => users.includes(caller));
        return void res.end(JSON.stringify(mine.map(([id, users]) => ({ id, name: id, alias: `alias-${id}`, members: users.map((user_id) => ({ user_id, role: "owner" })) }))));
      }
      const { workspace_alias } = JSON.parse(Buffer.concat(chunks).toString()) as { workspace_alias: string };
      res.end(JSON.stringify({ allowed: workspaces.get(workspace_alias.slice("alias-".length))?.includes(caller) ?? false }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, workspaces, url: `http://localhost:${(server.address() as AddressInfo).port}` };
}

async function freePort(): Promise<number> {
  const probe = http.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
