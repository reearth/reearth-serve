/** The Cloudflare Worker with its bindings counted. Built by `worker-host.ts`, driven over HTTP by `run.ts`. */
import runtime, * as instrumented from "../../../runtime/cloudflare/index";
import { resetJWKSCache } from "../../../core/auth/jwks";
import type { SqlStatement } from "../../../core/sql/port";
import { kindOfFetch, missed, record, recorded, taken, type Operation } from "./recorder";
import { work } from "./work";

export { ArchiveExtractorContainer, ThumbnailContainer } from "../../../runtime/cloudflare/index";

/** `worker-host.ts` adds this export while it bundles. */
const { resetArchives } = instrumented as unknown as { resetArchives: () => void };

type Call = (...args: unknown[]) => Promise<unknown>;

interface Prepared { statement: D1PreparedStatement; sql: string; args: unknown[] }
const prepared = new WeakMap<object, Prepared>();

const rowsRead = (result: unknown, op: Operation) => {
  const results = (Array.isArray(result) ? result : [result]) as D1Result[];
  results.forEach((r, i) => { op.statements![i].rowsRead = r?.meta?.rows_read; });
};

function countedStatement(entry: Prepared): D1PreparedStatement {
  const handle = {
    bind: (...args: unknown[]) => countedStatement({ ...entry, statement: entry.statement.bind(...args), args }),
    all: () => record({ kind: "db", name: "execute", target: "", statements: [asked(entry)] }, () => entry.statement.all(), rowsRead),
  } as unknown as D1PreparedStatement;
  prepared.set(handle, entry);
  return handle;
}

const asked = ({ sql, args }: Prepared) => ({ sql, args: JSON.stringify(args) });

function countedDb(db: D1Database): D1Database {
  return {
    prepare: (sql: string) => countedStatement({ statement: db.prepare(sql), sql, args: [] }),
    batch: (handles: D1PreparedStatement[]) => {
      const entries = handles.map((h) => prepared.get(h)!);
      return record({ kind: "db", name: "batch", target: "", statements: entries.map(asked) }, () => db.batch(entries.map((e) => e.statement)), rowsRead);
    },
  } as unknown as D1Database;
}

function counted<T extends object>(binding: T, kind: "kv" | "store" | "queue"): T {
  return new Proxy(binding, {
    get(target, name) {
      const method = Reflect.get(target, name) as unknown;
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => record(
        { kind, name: String(name), target: kind === "queue" ? "" : `${JSON.stringify(args[0])} ${rangeOf(args[1])}` },
        () => (method as Call).apply(target, args),
      );
    },
  });
}

const rangeOf = (options: unknown) => JSON.stringify((options as { range?: unknown } | undefined)?.range ?? "");

/** Multipart uploads go to the bucket's S3 endpoint, which only exists where the bucket does. */
const S3_HOST = "s3.invalid";
let bucket: R2Bucket;
let directory: string | undefined;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.hostname !== S3_HOST) return record({ kind: kindOfFetch(request.url, directory), name: request.method, target: request.url }, () => realFetch(request));
  const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));
  if (url.searchParams.has("uploads")) {
    return record({ kind: "store", name: "createMultipartUpload", target: key }, async () => new Response("<UploadId>upload</UploadId>"));
  }
  return record({ kind: "store", name: "completeMultipartUpload", target: key }, async () => {
    await request.text();
    await bucket.put(key, new Uint8Array(1024));
    return new Response("<CompleteMultipartUploadResult/>");
  });
};

const controls: Record<string, (request: Request, env: Env, url: URL) => Promise<unknown>> = {
  async reset() {},
  async take() { return { operations: await taken() }; },
  async missed() { return missed(); },
  async work() { return work(); },
  async cold(_request, _env, url) {
    resetArchives();
    if (url.searchParams.has("process")) resetJWKSCache();
  },
  async sql(request, env) {
    const statements = await request.json<SqlStatement[]>();
    return (await env.DB.batch(statements.map((s) => env.DB.prepare(s.sql).bind(...(s.args ?? []))))).map((r) => r.results);
  },
  async stored(_request, env, url) { return (await env.STORAGE.list({ prefix: url.searchParams.get("prefix")! })).objects.length; },
  async put(request, env, url) {
    const { readable, writable } = new FixedLengthStream(Number(request.headers.get("Content-Length")));
    const sent = request.body!.pipeTo(writable);
    await env.STORAGE.put(url.searchParams.get("key")!, readable, {
      httpMetadata: { contentType: request.headers.get("Content-Type") ?? undefined, contentEncoding: request.headers.get("Content-Encoding") ?? undefined },
    });
    await sent;
  },
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__perf/")) return Response.json(await controls[url.pathname.slice(8)](request, env, url) ?? null);
    bucket = env.STORAGE;
    directory = env.EXTERNAL_DIRECTORY_URL;
    const measured = {
      ...env,
      DB: countedDb(env.DB),
      KV: counted(env.KV, "kv"),
      STORAGE: counted(env.STORAGE, "store"),
      EXTRACTION_QUEUE: counted(env.EXTRACTION_QUEUE!, "queue"),
      THUMBNAIL_QUEUE: counted(env.THUMBNAIL_QUEUE!, "queue"),
    };
    // The Node runtime has a route for what a trigger starts here.
    if (url.pathname === "/internal/cron") {
      await recorded(() => runtime.scheduled!({ cron: "*/10 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, measured, ctx));
      return Response.json(null);
    }
    return recorded(() => runtime.fetch!(request, measured, ctx));
  },
} satisfies ExportedHandler<Env>;
