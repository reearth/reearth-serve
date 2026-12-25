import { Hono } from "hono";
import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, protect } from "../adapters/memory/fixture";
import { siteFixture, SUFFIX } from "../adapters/memory/site-fixture";
import { MemoryFileStorage } from "../adapters/memory/storage";
import { exporterApp } from "../runtime/event-exporter/app";
import { buildNodeRuntime } from "../runtime/node/deps";
import { RATE_LIMIT_PER_IP } from "./access/ratelimit";
import { createApp } from "./app";
import { bodyNeedsUser, limitedBody, MAX_BODY_BYTES, MAX_FORM_BYTES, takesFile } from "./body-limit";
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

  describe("with anonymous uploads off", () => {
    const closed = () => createApp({ ...deps(), anonymousUploadEnabled: false });

    test.each([
      ["POST", "/api/v1/assets/uploads"], ["POST", "/api/v1/assets/a1/uploads"], ["POST", "/api/v1/assets/uploads/u1/complete"],
      ["POST", "/api/v1/assets/a1/signed-urls"], ["PATCH", "/api/v1/assets/a1"], ["PUT", "/api/v1/assets/a1/active-version"],
    ])("%s %s does not read the body of a caller with no login and no session", async (method, path) => {
      const { stream, seen } = lazyBody(CHUNK);
      const res = await closed().request(path, sending(method, stream));
      expect([res.status, await res.json()]).toEqual([401, { error: expect.stringContaining("Anonymous upload is disabled") }]);
      expect(seen.bytes).toBe(0);
    });

    test("a session that still owns an asset can change it", async () => {
      const open = deps();
      const upload = await createApp(open).request("/api/v1/assets", sending("POST", "a", { "Content-Type": "text/plain", "Content-Length": "1", "X-Filename": "a.txt" }));
      const { asset: { id } } = await upload.json() as { asset: { id: string } };
      const patch = (headers: Record<string, string>) => createApp({ ...open, anonymousUploadEnabled: false })
        .request(`/api/v1/assets/${id}`, sending("PATCH", '{"description":"mine"}', headers));
      expect((await patch({ "X-Session-Id": upload.headers.get("X-Session-Id")! })).status).toBe(200);
      expect((await patch({ "X-Session-Id": "0123456789abcdef" })).status).toBe(401);
    });
  });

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

describe.each([
  ["the apex", "https://example.test", `/files/${ASSET_ID}/_serve/auth`],
  ["a site host", `https://${ASSET_ID}${SUFFIX}`, "/_serve/auth"],
])("the password form on %s", (_, origin, path) => {
  const PASSWORD = "\u20ac".repeat(128);
  const FORM = { "Content-Type": "application/x-www-form-urlencoded", Host: new URL(origin).host };

  async function form() {
    const { app, metadata } = await siteFixture();
    await protect(metadata, ASSET_ID, PASSWORD);
    return (body: BodyInit, headers: Record<string, string> = {}) => app.request(origin + path, sending("POST", body, { ...FORM, ...headers }));
  }
  const encoded = (next: string, extra = "") => `${new URLSearchParams({ next, password: PASSWORD })}${extra}`;

  test.each<[string, Record<string, string>, number]>([
    ["no Content-Length", {}, 2 * CHUNK],
    ["a Content-Length that is too small", { "Content-Length": "10" }, 2 * CHUNK],
    ["a Content-Length over the limit", { "Content-Length": String(MAX_FORM_BYTES + 1) }, 0],
  ])("over the limit with %s is refused and not read to its end", async (_name, headers, bytes) => {
    const { stream, seen } = lazyBody(100 * MAX_FORM_BYTES);
    const res = await (await form())(stream, headers);
    expect([res.status, await res.text()]).toEqual([413, "Payload too large"]);
    expect(Object.fromEntries(res.headers)).toMatchObject({ "cache-control": "no-store", "x-robots-tag": "noindex", "content-type": "text/plain; charset=utf-8" });
    expect(seen.bytes).toBe(bytes);
  });

  test("takes the longest address and password, and refuses one byte over the limit", async () => {
    const post = await form();
    const next = `/docs/?q=${"/".repeat(16 * 1024 - 9)}`;
    const longest = await post(encoded(next));
    expect([longest.status, longest.headers.get("Location")]).toEqual([303, next]);
    const pad = (size: number) => encoded("/", "&x=".padEnd(size - encoded("/").length, "a"));
    expect((await post(pad(MAX_FORM_BYTES))).status).toBe(303);
    expect((await post(pad(MAX_FORM_BYTES + 1))).status).toBe(413);
  });

  test("a form over the limit is not an attempt, with a right or a wrong password", async () => {
    const post = await form();
    const over = "&x=".padEnd(MAX_FORM_BYTES, "a");
    for (let i = 0; i <= RATE_LIMIT_PER_IP; i++) expect((await post(`password=wrong${over}`)).status).toBe(413);
    const right = await post(encoded("/", over));
    expect([right.status, right.headers.get("Set-Cookie")]).toEqual([413, null]);
    expect((await post(encoded("/"))).status).toBe(303);
  });

  test("takes a multipart form", async () => {
    const data = new FormData();
    data.set("password", PASSWORD);
    const multipart = new Response(data);
    const res = await (await form())(await multipart.arrayBuffer(), { "Content-Type": multipart.headers.get("Content-Type")! });
    expect(res.status).toBe(303);
  });
});

test("a password form that breaks off is a wrong attempt", async () => {
  const { app, metadata } = await siteFixture();
  await protect(metadata, ASSET_ID, "correct-horse-battery");
  const stream = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error("aborted")); } });
  const res = await app.request(`/files/${ASSET_ID}/_serve/auth`, sending("POST", stream, { "Content-Type": "application/x-www-form-urlencoded" }));
  expect([res.status, await res.text()]).toEqual([401, expect.stringContaining("Wrong password")]);
});

test("a body that breaks off answers 400 on a site host", async () => {
  const { app } = await siteFixture();
  const stream = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error("aborted")); } });
  const res = await app.request(`https://${ASSET_ID}${SUFFIX}/_serve/auth`, sending("POST", stream, { Host: `${ASSET_ID}${SUFFIX}` }));
  expect([res.status, await res.text()]).toEqual([400, "The request body ended early"]);
  expect(Object.fromEntries(res.headers)).toMatchObject({ "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" });
});

test("the event exporter checks its secret first, then the size", async () => {
  const app = exporterApp(SECRET, () => { throw new Error("not reached"); });
  const post = (secret: string) => {
    const { stream, seen } = lazyBody(MAX_BODY_BYTES + 1);
    return { seen, answer: app.request("/erasures", sending("POST", stream, { Authorization: `Bearer ${secret}` })) };
  };
  const stranger = post("wrong");
  expect((await stranger.answer).status).toBe(401);
  expect(stranger.seen.bytes).toBe(0);
  expect((await post(SECRET).answer).status).toBe(413);
});
