import { Hono } from "hono";
import { describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../adapters/memory/storage";
import { buildNodeRuntime } from "../runtime/node/deps";
import { createApp } from "./app";
import { bodyNeedsUser, limitedBody, MAX_BODY_BYTES, takesFile } from "./body-limit";
import type { AppEnv, Deps } from "./types";

const CHUNK = 64 * 1024;
const TOO_LARGE = { error: `The request body is larger than ${MAX_BODY_BYTES} bytes` };
const SECRET = "internal ".repeat(5).trim();
const ERASURE_SECRET = "erasure ".repeat(5).trim();

function deps(): Deps {
  const runtime = buildNodeRuntime({ SIGNING_SECRET: "x", ANONYMOUS_UPLOAD_ENABLED: "true", INTERNAL_API_SECRET: SECRET, EVENT_ERASURE_SECRET: ERASURE_SECRET });
  return { ...runtime.deps, storage: new MemoryFileStorage() };
}

/** `size` bytes in chunks, made only when they are read. */
function lazyBody(size: number) {
  const seen = { bytes: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = new Uint8Array(Math.min(CHUNK, size - seen.bytes)).fill(32);
      seen.bytes += next.length;
      if (next.length > 0) controller.enqueue(next);
      if (seen.bytes === size) controller.close();
    },
    cancel() { seen.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, seen };
}

const sending = (method: string, body: BodyInit, headers: Record<string, string> = {}): RequestInit =>
  ({ method, body, headers: { "Content-Type": "application/json", ...headers }, duplex: "half" }) as RequestInit;

/** A valid body of exactly `size` bytes. */
const metadata = (size: number) => {
  const [head, tail] = ['{"userMeta":{"note":"', '"}}'];
  return head + "a".repeat(size - head.length - tail.length) + tail;
};

describe("a body over the limit", () => {
  test.each<[string, Record<string, string>]>([
    ["no Content-Length", {}],
    ["a Content-Length that is too small", { "Content-Length": "10" }],
    ["a Content-Length that is no number", { "Content-Length": "ten" }],
  ])("with %s is refused and not read to its end", async (_, headers) => {
    const handler = vi.fn();
    const app = new Hono<AppEnv>().use(limitedBody).post("/", async (c) => { handler(await c.req.text()); return c.body(null); });
    const { stream, seen } = lazyBody(10 * MAX_BODY_BYTES);
    const res = await app.request("/", sending("POST", stream, headers));
    expect([res.status, await res.json()]).toEqual([413, TOO_LARGE]);
    expect(handler).not.toHaveBeenCalled();
    expect(seen).toEqual({ bytes: MAX_BODY_BYTES + CHUNK, cancelled: true });
  });

  test("that says so is refused before any of it is read", async () => {
    const app = new Hono<AppEnv>().use(limitedBody).post("/", (c) => c.body(null));
    const { stream, seen } = lazyBody(MAX_BODY_BYTES + 1);
    const res = await app.request("/", sending("POST", stream, { "Content-Length": String(MAX_BODY_BYTES + 1) }));
    expect(res.status).toBe(413);
    expect(seen.bytes).toBe(0);
  });
});

test("the body of a GET is left alone", async () => {
  const app = new Hono<AppEnv>().use(bodyNeedsUser, limitedBody).get("/", (c) => c.text("read"));
  const { stream, seen } = lazyBody(2);
  const res = await app.request(Object.defineProperty(new Request("http://localhost/"), "body", { value: stream }));
  expect([res.status, await res.text()]).toEqual([200, "read"]);
  expect(seen.bytes).toBe(0);
});

test("a body that breaks off answers 400", async () => {
  const app = new Hono<AppEnv>().use(limitedBody).post("/", (c) => c.body(null));
  const stream = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error("aborted")); } });
  expect((await app.request("/", sending("POST", stream))).status).toBe(400);
});

describe("the API", () => {
  test("parses a body at the limit and refuses one byte more", async () => {
    const app = createApp(deps());
    const patch = (size: number) => app.request("/api/v1/assets/0000000000000000", sending("PATCH", metadata(size)));
    const atLimit = await patch(MAX_BODY_BYTES);
    expect([atLimit.status, await atLimit.json()]).toEqual([404, { error: "Asset not found" }]);
    const over = await patch(MAX_BODY_BYTES + 1);
    expect([over.status, await over.json()]).toEqual([413, TOO_LARGE]);
  });

  test("takes a file larger than the limit, as an upload and as a new version", async () => {
    const app = createApp(deps());
    const upload = (path: string, headers: Record<string, string> = {}) => app.request(path, sending("POST", new Uint8Array(MAX_BODY_BYTES + 1), {
      "Content-Type": "application/octet-stream", "Content-Length": String(MAX_BODY_BYTES + 1), "X-Filename": "a.bin", ...headers,
    }));
    const first = await upload("/api/v1/assets");
    expect(first.status).toBe(201);
    const { asset: { id } } = await first.json() as { asset: { id: string } };
    const session = first.headers.get("X-Session-Id")!;
    expect((await upload(`/api/v1/assets/${id}`, { "X-Session-Id": session })).status).toBe(201);
  });

  test("only the two uploads of a file are outside the limit", () => {
    const routes = createApp(deps()).routes.filter(({ method, path }) => /^(POST|PUT|PATCH|DELETE)$/.test(method) && path.startsWith("/api/"));
    const outside = routes.filter(({ method, path }) => takesFile(method, path)).map(({ method, path }) => `${method} ${path}`);
    expect(new Set(outside)).toEqual(new Set(["POST /api/v1/assets", "POST /api/v1/assets/:id"]));
  });

  test.each(["/api/v1/projects", "/api/v1/projects/p1/compat/buckets", "/api/v1/workspaces", "/api/v1/workspaces/w1/members"])(
    "%s does not read the body of a caller who is not signed in", async (path) => {
      const { stream, seen } = lazyBody(CHUNK);
      const res = await createApp(deps()).request(path, sending("POST", stream));
      expect([res.status, await res.json()]).toEqual([401, { error: "Authentication required" }]);
      expect(seen.bytes).toBe(0);
    },
  );

  test.each(["/api/internal/jobs/j1/status", "/api/internal/events/erasures"])("%s checks its secret first, then the size", async (path) => {
    const app = createApp(deps());
    const post = (secret: string) => {
      const { stream, seen } = lazyBody(MAX_BODY_BYTES + 1);
      return { seen, answer: app.request(path, sending("POST", stream, { Authorization: `Bearer ${secret}` })) };
    };
    const stranger = post("wrong");
    expect((await stranger.answer).status).toBe(401);
    expect(stranger.seen.bytes).toBe(0);
    expect((await post(path.includes("events") ? ERASURE_SECRET : SECRET).answer).status).toBe(413);
  });
});
