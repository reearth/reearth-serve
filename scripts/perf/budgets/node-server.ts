/** The Node runtime with its database client and object-store client counted. Driven over HTTP by `run.ts`. */
import { Session } from "node:inspector/promises";
import { serve, type HttpBindings } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { NodeSqlClient } from "../../../adapters/memory/sqlite-node";
import { S3Client } from "../../../adapters/s3/client";
import { createArchiveCache } from "../../../core/archive";
import { resetJWKSCache } from "../../../core/auth/jwks";
import type { SqlClient, SqlStatement } from "../../../core/sql/port";
import { buildNodeRuntime } from "../../../runtime/node/deps";
import { createNodeHandler } from "../../../runtime/node/index";
import { withBodyRead } from "../../../runtime/node/request-body";
import { kindOfFetch, missed, notCounted, record, recorded, taken, type Kind } from "./recorder";

let sql: SqlClient | undefined;
const asStatement = ({ sql, args }: SqlStatement) => ({ sql, args: JSON.stringify(args ?? [], (_, v: unknown) => (typeof v === "bigint" ? String(v) : v)) });

/** This runtime keeps its key-value store and its queues in tables; elsewhere they are services of their own. */
function kindOf(sql: string): Kind {
  if (/\b(FROM|INTO|UPDATE)\s+kv\b/i.test(sql)) return "kv";
  return /\bqueue_messages\b/i.test(sql) ? "queue" : "db";
}

const { execute, batch } = NodeSqlClient.prototype;
NodeSqlClient.prototype.execute = function (text, args) {
  sql ??= this;
  return record({ kind: kindOf(text), name: /^\s*SELECT/i.test(text) ? "get" : "put", target: JSON.stringify(args), statements: [asStatement({ sql: text, args })] }, () => execute.call(this, text, args));
};
NodeSqlClient.prototype.batch = function (statements) {
  return record({ kind: "db", name: "batch", target: "", statements: statements.map(asStatement) }, () => batch.call(this, statements));
};
const { send } = S3Client.prototype;
S3Client.prototype.send = function (request) {
  return record({ kind: "store", name: request.operation, target: `${request.path} ${request.headers?.Range ?? ""}` }, () => send.call(this, request));
};

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  // The object-store client is counted by operation above.
  if (url.startsWith(process.env.OBJECT_STORE_ENDPOINT!)) return realFetch(input, init);
  return record({ kind: kindOfFetch(url, process.env.EXTERNAL_DIRECTORY_URL), name: init?.method ?? "GET", target: url }, () => realFetch(input, init));
};

const runtime = buildNodeRuntime();
await runtime.kv.get("warm");
const freshHandler = () => createNodeHandler({ ...runtime, deps: { ...runtime.deps, archives: createArchiveCache() } });
let handler = freshHandler();

let used = { cpuMs: 0, ms: 0, heldBytes: 0, mostBytes: 0 };
let finished: Promise<void> = Promise.resolve();
let profiler: Session | undefined;
let watchMemory = false;

const held = () => {
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
};

/** From the request's arrival to the end of its response, which only this process can see. */
function measured(env: HttpBindings, answer: () => Promise<Response>): Promise<Response> {
  if (watchMemory) global.gc!();
  const before = held();
  let peak = before;
  // Collected before each look, so this is what the request holds and not what it has dropped. Between two
  // looks the collector may have dropped something large, so the most seen without collecting is kept as well.
  let most = before;
  let watching = watchMemory;
  const look = () => {
    most = Math.max(most, held());
    if (watching) setImmediate(look);
  };
  look();
  const timer = watchMemory ? setInterval(() => { global.gc!(); peak = Math.max(peak, held()); }, 5) : undefined;
  const cpu = process.cpuUsage();
  const from = performance.now();
  finished = new Promise((resolve) => env.outgoing.once("close", () => {
    const { user, system } = process.cpuUsage(cpu);
    clearInterval(timer);
    watching = false;
    used = { cpuMs: (user + system) / 1000, ms: performance.now() - from, heldBytes: peak - before, mostBytes: most - before };
    resolve();
  }));
  return answer();
}

const controls: Record<string, (request: Request, url: URL) => Promise<unknown>> = {
  async reset(_, url) {
    watchMemory = url.searchParams.has("memory");
  },
  async take() {
    await finished;
    return { operations: await taken(), ...used };
  },
  async missed() { return missed(); },
  async cold(_, url) {
    handler = freshHandler();
    if (url.searchParams.has("process")) resetJWKSCache();
  },
  async sql(request) { const statements = await request.json() as SqlStatement[]; return (await notCounted(() => sql!.batch(statements))).map((r) => r.rows); },
  async profile(_, url) {
    if (url.searchParams.has("start")) {
      profiler = new Session();
      profiler.connect();
      await profiler.post("Profiler.enable");
      await profiler.post("Profiler.setSamplingInterval", { interval: 100 });
      await profiler.post("Profiler.start");
      return;
    }
    const { profile } = await profiler!.post("Profiler.stop");
    profiler!.disconnect();
    return profile;
  },
  async rss() {
    global.gc!();
    return { rss: process.memoryUsage().rss, held: held() };
  },
};

const server = serve({
  port: Number(process.env.PORT), hostname: "127.0.0.1",
  async fetch(request, env) {
    const bindings = env as HttpBindings;
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__perf/")) return Response.json(await controls[url.pathname.slice(8)](request, url) ?? null);
    return withBodyRead(await measured(bindings, () => recorded(() => handler(request, bindings))), bindings.incoming);
  },
}, () => process.send!({ port: (server.address() as AddressInfo).port }));
process.on("disconnect", () => process.exit(0));
