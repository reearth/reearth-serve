// What a kept-alive connection does after the server answers an upload, over real sockets.
import { once } from "node:events";
import { Agent, createServer as createHttpServer, request, type IncomingMessage } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { serve, type HttpBindings, type ServerType } from "@hono/node-server";
import { SignJWT, importPKCS8 } from "jose";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import type { FileStorage } from "../../core/asset/repository";
import { issueCredential } from "../../core/compat/credential";
import type { BucketName } from "../../core/compat/model";
import { buildNodeRuntime, type NodeRuntime } from "./deps";
import { listen } from "./index";
import { isApiRequest } from "../../core/errors";
import { withBodyRead } from "./request-body";

/** The library's own limit on an unread body is 500 ms, so a broken connection shows within this. */
const WATCH_MS = 900;
const MIB = 1024 * 1024;

vi.setConfig({ testTimeout: 30_000 });

let servers: ServerType[] = [];
const agents: Agent[] = [];

afterEach(async () => {
  for (const agent of agents.splice(0)) agent.destroy();
  await Promise.all(servers.map((server) => {
    const closed = new Promise((resolve) => server.close(resolve));
    if ("closeAllConnections" in server) server.closeAllConnections();
    return closed;
  }));
  servers = [];
});

/** `CAPACITY` bytes of storage, so an upload past it is refused after its body was opened. */
const CAPACITY = 20 * MIB;
const STORAGE_HOST = "storage.localhost";
let readOnly: Record<string, string>;

async function readOnlyKey(runtime: NodeRuntime, port: number): Promise<Record<string, string>> {
  const { projects, compat } = runtime.deps;
  await projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  await compat.insertBucket({ name: "media" as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  const { credential, keyFile } = await issueCredential({
    projectId: "p1", bucket: "media" as BucketName, role: "viewer", label: null, createdBy: "u1",
    apiOrigin: `http://${STORAGE_HOST}:${port}`, now: Date.now(),
  });
  await compat.insertCredential(credential);
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: keyFile.private_key_id })
    .setIssuer(keyFile.client_email).setSubject(keyFile.client_email).setAudience(new URL(keyFile.token_uri).origin)
    .setIssuedAt(now).setExpirationTime(now + 3600).sign(await importPKCS8(keyFile.private_key, "RS256"));
  return { Host: `${STORAGE_HOST}:${port}`, Authorization: `Bearer ${token}`, "Content-Type": "text/plain" };
}

async function start(storage: FileStorage = new MemoryFileStorage(CAPACITY)): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  const runtime = buildNodeRuntime({
    PORT: String(port), ANONYMOUS_UPLOAD_ENABLED: "true", COMPAT_GCS_HOST: `${STORAGE_HOST}:${port}`,
  });
  readOnly = await readOnlyKey(runtime, port);
  servers = listen({ ...runtime, deps: { ...runtime.deps, storage } }, () => {});
  await Promise.allSettled(servers.map((server) => server.listening || once(server, "listening")));
  return port;
}

/** A server that answers through `withBodyRead` with whatever `handle` returns. */
async function answering(handle: (req: Request, incoming: IncomingMessage) => Response | Promise<Response>): Promise<number> {
  const server = serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (req: Request, env: unknown) => {
      const incoming = (env as HttpBindings).incoming as IncomingMessage;
      return withBodyRead(await handle(req, incoming), incoming, () => isApiRequest(req));
    },
  });
  servers.push(server);
  if (!server.listening) await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

type Answer = { status: number; connection: string | undefined; localPort: number | undefined; body: string };

/** One client connection at a time, kept alive as a proxy keeps its upstream. */
function client(port: number) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  return (method: string, path: string, headers: Record<string, string> = {}, body?: Uint8Array) =>
    new Promise<Answer>((resolve, reject) => {
      let localPort: number | undefined;
      const req = request({ host: "127.0.0.1", port, method, path, agent, headers: { ...headers, ...(body && { "Content-Length": String(body.length) }) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => resolve({
          status: res.statusCode!, connection: res.headers.connection, localPort, body: Buffer.concat(chunks).toString(),
        }));
      });
      req.on("socket", (socket) => {
        localPort = socket.localPort;
        socket.once("connect", () => { localPort = socket.localPort; });
      });
      req.on("error", reject);
      req.end(body);
    });
}

/** Requests one after another until the watch ends; a broken connection rejects. */
async function keepUsing(send: ReturnType<typeof client>): Promise<Answer[]> {
  const answers: Answer[] = [];
  for (const end = Date.now() + WATCH_MS; Date.now() < end;) answers.push(await send("GET", "/api/v1/health"));
  return answers;
}

const upload = { "X-Filename": "a.bin", "Content-Type": "application/octet-stream" };
/** The server's side of a request whose declared body never arrives. */
async function unfinished(): Promise<IncomingMessage> {
  const server = createHttpServer().listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  connect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port })
    .on("error", () => {}).write("GET / HTTP/1.1\r\nHost: a\r\nContent-Length: 10\r\n\r\n");
  const [incoming] = await once(server, "request") as [IncomingMessage];
  return incoming;
}

const fill = (send: ReturnType<typeof client>) => send("POST", "/api/v1/assets", upload, new Uint8Array(CAPACITY - 100_000));

type Refusal = { status: number; method: string; path: string; headers: () => Record<string, string>; full?: boolean };
const refusals: [string, Refusal][] = [
  ["storage is full", { status: 413, method: "POST", path: "/api/v1/assets", headers: () => upload, full: true }],
  ["a read-only storage key", { status: 403, method: "PUT", path: "/media/a.txt", headers: () => readOnly }],
  ["a missing filename", { status: 400, method: "POST", path: "/api/v1/assets", headers: () => ({}) }],
  ["a new version of an unknown asset", { status: 404, method: "POST", path: "/api/v1/assets/0000000000000000", headers: () => upload }],
  ["a path outside the API", { status: 404, method: "PUT", path: "/elsewhere", headers: () => ({}) }],
];

describe("a connection after a refused upload", () => {
  test.each(refusals)("%s: later requests on it succeed", async (_, { status, method, path, headers, full }) => {
    const port = await start();
    if (full) expect((await fill(client(port))).status).toBe(201);
    // Several at once, because the break depends on when the body arrives.
    await Promise.all(Array.from({ length: 8 }, async () => {
      const send = client(port);
      const refused = await send(method, path, headers(), new Uint8Array(209_000));
      expect(refused).toMatchObject({ status, connection: "keep-alive" });
      const next = await keepUsing(send);
      expect(new Set(next.map((a) => `${a.status} ${a.localPort}`))).toEqual(new Set([`200 ${refused.localPort}`]));
    }));
  });

  test("a JSON body over the limit gets its 413, with and without a Content-Length", async () => {
    const url = `http://127.0.0.1:${await start()}/api/v1/assets/0000000000000000`;
    const bytes = new Uint8Array(3 * MIB).fill(32);
    for (const body of [bytes, new Blob([bytes]).stream()]) {
      const res = await fetch(url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body, duplex: "half" } as RequestInit);
      expect([res.status, await res.json()]).toEqual([413, expect.objectContaining({ code: "body_too_large", detail: expect.stringContaining("larger than") })]);
    }
  });

  test("a refusal in the moment the body is opened keeps the connection", async () => {
    const send = client(await answering((req) => {
      void req.body;
      return new Response("no", { status: 403 });
    }));
    const refused = await send("POST", "/", {}, new Uint8Array(209_000));
    const next = await send("POST", "/", {}, new Uint8Array(10));
    expect(refused).toMatchObject({ status: 403, connection: "keep-alive" });
    expect(next).toMatchObject({ status: 403, localPort: refused.localPort });
  });

  test("a large refused body still gets its answer, which says that the connection closes", async () => {
    const send = client(await start());
    const refused = await send("POST", "/api/v1/assets", upload, new Uint8Array(100 * MIB));
    expect(refused).toMatchObject({ status: 413, connection: "close", body: expect.stringContaining("exceeds storage capacity") });
    for (const answer of await keepUsing(send)) expect(answer.status).toBe(200);
  });

  test.each([308, 416, 304])("a %i answer without a body arrives while a large body is still being sent", async (status) => {
    const port = await answering(() => new Response(null, { status }));
    const answers = await Promise.all(Array.from({ length: 6 }, () => client(port)("PUT", "/", {}, new Uint8Array(20 * MIB))));
    for (const answer of answers) expect(answer).toMatchObject({ status, connection: "close" });
  });

  test("an answer without a body does not wait for a client that stopped sending", async () => {
    const socket = connect({ host: "127.0.0.1", port: await answering(() => new Response(null, { status: 308 })) });
    const closed = once(socket, "close");
    socket.write(`PUT / HTTP/1.1\r\nHost: a\r\nContent-Length: ${100 * MIB}\r\n\r\npartial`);
    const [answer] = await once(socket, "data");
    const answered = Date.now();
    expect(String(answer)).toMatch(/^HTTP\/1\.1 308 [^]*content-length: 0/i);
    await closed;
    expect(Date.now() - answered).toBeGreaterThan(1000);
  });

  test("a failure that no error handler caught says that the connection closes", async () => {
    const storage = new MemoryFileStorage(CAPACITY);
    storage.put = async (_key, body) => {
      await body.getReader().read();
      throw "not an Error";
    };
    const port = await start(storage);
    const send = client(port);
    expect(await send("POST", "/api/v1/assets", upload, new Uint8Array(3 * MIB))).toMatchObject({ status: 500, connection: "close", body: expect.stringContaining("internal_error") });
    for (const answer of await keepUsing(send)) expect(answer.status).toBe(200);
  });

  test("a body sent during a download is not read without limit", async () => {
    let incoming!: IncomingMessage;
    const chunk = new Uint8Array(64 * 1024);
    const port = await answering((_, i) => {
      incoming = i;
      return new Response(new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(chunk); } }));
    });
    const socket = connect({ host: "127.0.0.1", port }).on("error", () => {});
    socket.pause();
    socket.write(`POST / HTTP/1.1\r\nHost: a\r\nContent-Length: ${10_000 * MIB}\r\n\r\n`);
    const send = () => { while (socket.write(chunk)); };
    socket.on("drain", send);
    send();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const read = incoming.socket.bytesRead;
    socket.destroy();
    expect(read).toBeGreaterThan(MIB);
    expect(read).toBeLessThan(8 * MIB);
  });

  describe("code that still reads the body after the answer", () => {
    async function readBehind(size: number, read: (req: Request) => Promise<number>) {
      let outcome!: Promise<number | "failed">;
      const port = await answering(async (req) => {
        outcome = read(req).catch(() => "failed" as const);
        await new Promise(setImmediate);
        return new Response("busy", { status: 503 });
      });
      expect((await client(port)("PUT", "/", {}, new Uint8Array(size))).status).toBe(503);
      return outcome;
    }
    const collected = async (req: Request) => (await req.arrayBuffer()).byteLength;
    const streamed = async (req: Request) => {
      let total = 0;
      const reader = req.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return total;
        total += value.byteLength;
      }
    };

    test.each([["collected", collected], ["streamed", streamed]])("gets all of a small one, %s", async (_, read) => {
      expect(await readBehind(800_000, read)).toBe(800_000);
    });

    test.each([["collected", collected], ["streamed", streamed]])("never takes part of a large one for the whole, %s", async (_, read) => {
      const size = 40 * MIB;
      expect(["failed", size]).toContain(await readBehind(size, read));
    });
  });

  test("a download asked for with an unfinished body is streamed, not collected first", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(MIB);
    const endless = new Response(new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(chunk); } }));
    const answer = await withBodyRead(endless, await unfinished());
    const reader = answer.body!.getReader();
    for (let i = 0; i < 3; i++) expect((await reader.read()).value).toBe(chunk);
    expect(pulled).toBeLessThan(10);
    await reader.cancel();
  });

  test("a client that stops sending gets its answer, and the server closes the connection", async () => {
    const port = await start();
    const socket = connect({ host: "127.0.0.1", port });
    let received = "";
    socket.on("data", (chunk) => { received += chunk; });
    const closed = once(socket, "close");
    socket.write(`POST /api/v1/assets HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Filename: a.bin\r\nContent-Length: ${100 * MIB}\r\n\r\npartial`);
    await closed;
    expect(received).toMatch(/^HTTP\/1\.1 413 /);
    expect(received.toLowerCase()).toContain("connection: close");
  });

  test("a refusal says how long it is, so the client has all of it before the connection closes", async () => {
    const socket = connect({ host: "127.0.0.1", port: await start() });
    const closed = once(socket, "close");
    socket.write(`POST /api/v1/assets HTTP/1.1\r\nHost: a\r\nX-Filename: a.bin\r\nContent-Length: ${100 * MIB}\r\n\r\npartial`);
    let received = "";
    const whole = new Promise<number>((resolve) => socket.on("data", (chunk) => {
      received += chunk;
      const [head, body] = received.split("\r\n\r\n");
      if (body && body.length === Number(/^content-length: (\d+)$/im.exec(head!)?.[1])) resolve(Date.now());
    }));
    const complete = await Promise.race([whole, closed.then(() => Infinity)]);
    await closed;
    expect(received).toMatch(/^HTTP\/1\.1 413 /);
    expect(Date.now() - complete).toBeGreaterThan(1000);
  });

  test("a long error page is passed on whole, in the pieces it comes in", async () => {
    const pieces = Array.from({ length: 5 }, (_, i) => new Uint8Array(40_000).fill(65 + i));
    const page = new ReadableStream<Uint8Array>({
      pull(c) { const next = pieces.shift(); if (next) c.enqueue(next); else c.close(); },
    });
    const port = await answering(() => new Response(page, { status: 404 }));
    const { status, body } = await client(port)("PUT", "/", {}, new Uint8Array(3 * MIB));
    expect(status).toBe(404);
    expect(body).toBe(["A", "B", "C", "D", "E"].map((letter) => letter.repeat(40_000)).join(""));
  });

  test("a refusal that fails while it is read answers 500 and closes the connection", async () => {
    const port = await answering(() => new Response(new ReadableStream({ pull(c) { c.error(new Error("gone")); } }), { status: 404 }));
    const answer = await client(port)("PUT", "/", {}, new Uint8Array(3 * MIB));
    expect(answer).toMatchObject({ status: 500, connection: "close" });
    expect(JSON.parse(answer.body)).toEqual({ error: "Internal server error" });
    const api = await client(port)("PUT", "/api/%761/assets", {}, new Uint8Array(3 * MIB));
    expect(JSON.parse(api.body)).toMatchObject({ status: 500, code: "internal_error" });
  });

  test("a client that keeps sending after its answer is cut off before it has sent everything", async () => {
    let incoming!: IncomingMessage;
    const port = await answering((_, i) => {
      incoming = i;
      return new Response("no", { status: 403 });
    });
    const socket = connect({ host: "127.0.0.1", port }).on("error", () => {});
    socket.resume();
    const closed = new Promise((resolve) => socket.on("close", resolve));
    socket.write(`POST / HTTP/1.1\r\nHost: a\r\nContent-Length: ${10_000 * MIB}\r\n\r\n`);
    const chunk = new Uint8Array(MIB);
    const send = () => { while (!socket.destroyed && socket.write(chunk)); };
    socket.on("drain", send);
    send();
    await closed;
    expect(incoming.socket.bytesRead).toBeGreaterThan(8 * MIB);
    expect(incoming.socket.bytesRead).toBeLessThan(80 * MIB);
  });
});

test("accepted uploads reuse one connection", async () => {
  const send = client(await start());
  const ports = new Set<number | undefined>();
  for (let i = 0; i < 5; i++) {
    const { status, connection, localPort } = await send("POST", "/api/v1/assets", upload, new Uint8Array(2 * MIB));
    expect({ status, connection }).toEqual({ status: 201, connection: "keep-alive" });
    ports.add(localPort);
  }
  for (const answer of await keepUsing(send)) ports.add(answer.localPort);
  expect(ports.size).toBe(1);
});
