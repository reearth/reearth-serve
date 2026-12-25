import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { BUCKET, k, meta, mountFixture, bodyOf, zipOf } from "../../adapters/memory/mount-fixture";
import { headersOf, upstreamServer, type UpstreamServer } from "../../adapters/memory/upstream-fixture";
import type { Deps } from "../types";
import { SubrequestBudget } from "../cleanup/usecase";
import { IMPORT_COST, IMPORTS_PER_PASS, MAX_IMPORT_ATTEMPTS, retryDelay, runImports } from "./import";
import { HOLD_STALE_MS } from "./layer";
import type { BucketName } from "./model";

const media = BUCKET as BucketName;
const PHOTO = "assets/aa/bb/photo.jpg";
let server: UpstreamServer;
let errors: ReturnType<typeof vi.spyOn>;
beforeAll(async () => { server = await upstreamServer(); });
beforeEach(() => { errors = vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => {
  server.be(null);
  server.objects.clear();
  server.requests.length = 0;
  vi.restoreAllMocks();
});
afterAll(() => server.close());

async function importing(over: Partial<Deps> = {}, maxImportBytes = 1024 * 1024) {
  const clock = { at: Date.now() };
  const f = await mountFixture({
    now: () => clock.at, compatUpstreams: server.upstreams({ maxImportBytes, timeouts: { answerMs: 500, idleMs: 500 } }), ...over,
  });
  await f.compat.updateBucket("p1", media, { upstream: "old", defaultObjectAccess: "public" });
  const pass = (budget = new SubrequestBudget(100_000)) => runImports(f.deps, budget, () => clock.at);
  return {
    ...f, clock, pass,
    queue: (...keys: string[]) => f.compat.imports.enqueue(media, keys.map(k), clock.at, true),
    step: (key: string) => {
      const { state, error, attempts, verifiedBy } = f.compat.imports.rows.get(`${media}\0${key}`)!;
      return { state, error, attempts, verifiedBy };
    },
    async text(key: string) {
      const opened = await f.viewer.open(media, k(key));
      if (!opened.ok) return opened.error.code;
      const found = await opened.value.locate({ range: null, ifRange: undefined });
      return found && "file" in found ? new Response(found.file.body).text() : "refused";
    },
  };
}

describe("a copy", () => {
  test("is an object like any other, and the upstream is no longer asked", async () => {
    server.put(PHOTO, "bytes", { headers: { "Content-Type": "image/jpeg", "x-amz-meta-app": "7" } });
    const f = await importing();
    await f.queue(PHOTO);
    expect(await f.pass()).toEqual({ done: 1, skipped: 0, failed: 0, retried: 0, interrupted: 0, bytes: 5 });
    server.objects.clear();
    server.requests.length = 0;
    expect(await f.text(PHOTO)).toBe("bytes");
    expect(await f.viewer.head(media, k(PHOTO))).toMatchObject({ ok: true, value: { contentType: "image/jpeg", userMeta: { app: "7" }, size: 5 } });
    expect(server.requests).toEqual([]);
    expect(f.assets()).toMatchObject([{ access: "public", filename: "photo.jpg", projectId: "p1" }]);
    expect(f.step(PHOTO)).toEqual({ state: "done", error: null, attempts: 1, verifiedBy: "md5" });
    expect(await f.pass()).toMatchObject({ done: 0 });
  });

  test("of an archive shows its entries", async () => {
    server.put("assets/aa/bb/city.zip", Buffer.from(zipOf("a.json")));
    const f = await importing();
    await f.queue("assets/aa/bb/city.zip");
    await f.pass();
    expect(await f.text("assets/aa/bb/city/a.json")).toBe("body of a.json");
    expect(await f.compat.notices.claim(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).toBeNull();
  });

  test.each([
    ["crc32c", { ETag: '"opaque-2"', "x-goog-hash": "crc32c=AAAAAA==" }, ""],
    ["size", { ETag: '"opaque-2"' }, "x"],
  ])("says that %s was all there was to check", async (verifiedBy, headers, body) => {
    server.put("a", body, { headers });
    const f = await importing();
    await f.queue("a");
    await f.pass();
    expect(f.step("a")).toMatchObject({ state: "done", verifiedBy });
  });
});

describe("bytes that are not the declared ones are never bound", () => {
  const md5 = (text: string) => createHash("md5").update(text).digest("base64");
  test.each<[string, Record<string, string>]>([
    ["md5", { "x-goog-hash": `md5=${md5("other")}` }],
    ["crc32c", { ETag: '"opaque-1"', "x-goog-hash": "crc32c=AAAAAA==" }],
  ])("wrong %s", async (_, headers) => {
    server.put("a", "bytes", { headers });
    const f = await importing();
    await f.queue("a");
    expect(await f.pass()).toMatchObject({ retried: 1, done: 0 });
    expect(f.step("a")).toMatchObject({ state: "queued", error: "bad_digest" });
    expect(f.assets()).toEqual([]);
    expect(f.bindings()).toEqual([]);
  });

  test("a body cut short, or one that stalls", async () => {
    server.put("a", "0123456789");
    const f = await importing();
    server.be((req, res) => {
      if (req.method === "HEAD") return server.honest(req, res);
      res.writeHead(200, { "Content-Length": 10, ETag: `"${createHash("md5").update("0123456789").digest("hex")}"` });
      res.write("0123", () => res.destroy());
    });
    await f.queue("a");
    expect(await f.pass()).toMatchObject({ retried: 1 });
    expect(f.step("a")).toMatchObject({ state: "queued", error: "cut_short" });
    expect(f.assets()).toEqual([]);
    server.be(null);
    f.clock.at += retryDelay(1);
    expect(await f.pass()).toMatchObject({ done: 1 });
    expect(await f.text("a")).toBe("0123456789");
  });
});

describe("a step ends as", () => {
  test.each<[string, string, string, (f: Awaited<ReturnType<typeof importing>>) => Promise<unknown>]>([
    ["exists when the key was written here", "skipped", "exists", (f) => f.put(PHOTO, "newer")],
    ["deleted when it was deleted here", "skipped", "deleted", (f) => f.editor.delete(media, k(PHOTO))],
    ["no_upstream when the bucket's was cleared", "skipped", "no_upstream", (f) => f.compat.updateBucket("p1", media, { upstream: null })],
    ["unknown_profile when the operator took it away", "failed", "unknown_profile", (f) => f.compat.updateBucket("p1", media, { upstream: "gone" })],
    ["missing when the upstream does not have it", "failed", "missing", async () => server.objects.clear()],
  ])("%s", async (_, state, error, before) => {
    server.put(PHOTO, "older");
    const f = await importing();
    await before(f);
    await f.queue(PHOTO);
    await f.pass();
    expect(f.step(PHOTO)).toMatchObject({ state, error });
    expect(server.requests.filter((r) => r.method === "GET")).toEqual([]);
    expect(await f.text(PHOTO)).toBe(error === "exists" ? "newer" : error === "unknown_profile" ? "upstream_unavailable" : "no_such_key");
  });

  test("too_large above the runtime's limit, read not at all", async () => {
    server.put("a", "x".repeat(101));
    const f = await importing({}, 100);
    await f.queue("a");
    await f.pass();
    expect(f.step("a")).toMatchObject({ state: "failed", error: "too_large" });
    expect(server.requests.map((r) => r.method)).toEqual(["HEAD"]);
    expect(await f.text("a")).toBe("x".repeat(101));
  });

  test("failed after its last attempt, each further apart, and an admin may queue it again", async () => {
    const f = await importing();
    server.be((_, res) => void res.writeHead(500).end());
    await f.queue("a");
    for (let i = 1; i <= MAX_IMPORT_ATTEMPTS; i++) {
      expect(f.step("a").state).toBe("queued");
      await f.pass();
      expect(await f.pass()).toMatchObject({ retried: 0, failed: 0 });
      f.clock.at += retryDelay(i);
    }
    expect(f.step("a")).toMatchObject({ state: "failed", error: "upstream_status_500", attempts: MAX_IMPORT_ATTEMPTS });
    expect(errors.mock.calls.flat().join(" ")).not.toContain("upstream-secret");
    server.be(null);
    server.put("a", "x");
    await f.queue("a");
    expect(await f.pass()).toMatchObject({ done: 1 });
  });
});

describe("while a copy is under way", () => {
  /** Runs `meanwhile` once the upstream was asked for the bytes and before it sends them. */
  async function during(meanwhile: (f: Awaited<ReturnType<typeof importing>>) => Promise<unknown>) {
    server.put(PHOTO, "older");
    const f = await importing();
    server.be((req, res) => {
      if (req.method === "HEAD") return server.honest(req, res);
      void meanwhile(f).then(() => server.honest(req, res));
    });
    await f.queue(PHOTO);
    const pass = await f.pass();
    server.be(null);
    return { f, pass };
  }

  test("a write lands first and is kept", async () => {
    let wrote: unknown;
    const { f } = await during(async (g) => { wrote = await g.editor.put(BUCKET, k(PHOTO), meta(), bodyOf("newer")); });
    expect(wrote).toMatchObject({ ok: true });
    expect(await f.text(PHOTO)).toBe("newer");
    expect(f.step(PHOTO).state).not.toBe("done");
    f.clock.at += retryDelay(1);
    await f.pass();
    expect(f.step(PHOTO)).toMatchObject({ state: "skipped", error: "exists" });
    expect(f.assets()).toHaveLength(1);
  });

  test("a delete holds", async () => {
    const { f } = await during((g) => g.editor.delete(media, k(PHOTO)));
    expect(f.step(PHOTO).state).not.toBe("done");
    expect(await f.text(PHOTO)).toBe("no_such_key");
    f.clock.at += HOLD_STALE_MS;
    await f.pass();
    expect(f.step(PHOTO)).toMatchObject({ state: "skipped", error: "deleted" });
    expect(f.assets()).toEqual([]);
  });

  test("a write and then a delete leave nothing", async () => {
    const { f } = await during(async (g) => {
      await g.put(PHOTO, "newer");
      await g.editor.delete(media, k(PHOTO));
    });
    expect(await f.text(PHOTO)).toBe("no_such_key");
  });

  test("the bucket turning private makes the copy private too", async () => {
    const { f } = await during((g) => g.compat.updateBucket("p1", media, { defaultObjectAccess: "restricted" }));
    f.clock.at += retryDelay(1);
    await f.pass();
    expect(f.step(PHOTO)).toMatchObject({ state: "done" });
    expect(f.assets()).toMatchObject([{ access: "restricted" }]);
  });

  test("clearing the upstream stops it", async () => {
    const { f } = await during((g) => g.compat.updateBucket("p1", media, { upstream: null }));
    expect(f.step(PHOTO).state).not.toBe("done");
    expect(await f.text(PHOTO)).toBe("no_such_key");
  });
});

describe("a pass that died", () => {
  test("is taken over once its hold is stale, and what it wrote goes", async () => {
    server.put(PHOTO, "bytes");
    const f = await importing();
    await f.queue(PHOTO);
    const put = vi.spyOn(f.storage, "put");
    const bind = vi.spyOn(f.compat.imports, "bind").mockImplementationOnce(() => new Promise(() => {}));
    void f.pass();
    await vi.waitFor(() => expect(bind).toHaveBeenCalled());
    const written = put.mock.calls.map(([path]) => path);
    const [left] = [...f.compat.imports.rows.values()].map((r) => r.assetId!);

    expect(await f.pass()).toMatchObject({ done: 0 });
    expect(await f.text(PHOTO)).toBe("bytes");
    f.clock.at += HOLD_STALE_MS + 1;
    expect(await f.pass()).toMatchObject({ done: 1 });
    expect(await f.text(PHOTO)).toBe("bytes");
    expect(f.assets().map((a) => a.id)).not.toContain(left);
    expect(f.assets()).toHaveLength(1);
    for (const path of written) expect(await f.storage.head(path)).toBeNull();
    expect(written).toHaveLength(1);
  });

  test("before it learned that its bind had landed keeps the object", async () => {
    server.put(PHOTO, "bytes");
    const f = await importing();
    await f.queue(PHOTO);
    const { imports } = f.compat;
    const bind = imports.bind.bind(imports);
    vi.spyOn(imports, "bind").mockImplementationOnce(async (...args) => {
      await bind(...args);
      throw new Error("the answer was lost");
    });
    expect(await f.pass()).toMatchObject({ done: 0, interrupted: 1 });
    expect(await f.text(PHOTO)).toBe("bytes");
    server.objects.clear();
    f.clock.at += HOLD_STALE_MS + 1;
    await f.pass();
    expect(await f.text(PHOTO)).toBe("bytes");
    expect(f.step(PHOTO)).toMatchObject({ state: "done", attempts: 1 });
    expect(f.assets()).toHaveLength(1);
  });

  test("before its bind landed is taken over, and the step after it runs in the same pass", async () => {
    server.put("a", "x");
    server.put("b", "y");
    const f = await importing();
    await f.queue("a", "b");
    vi.spyOn(f.compat.imports, "bind").mockRejectedValueOnce(new Error("the database is away"));
    expect(await f.pass()).toMatchObject({ done: 1, interrupted: 1 });
    expect([f.step("a").state, f.step("b").state]).toEqual(["running", "done"]);
    f.clock.at += HOLD_STALE_MS + 1;
    expect(await f.pass()).toMatchObject({ done: 1, interrupted: 0 });
    expect(await f.text("a")).toBe("x");
    expect(f.assets()).toHaveLength(2);
  });

  test("a bind that was stored although its answer was lost keeps the object, and the step is done", async () => {
    server.put("a", "x");
    const f = await importing();
    await f.queue("a");
    const bind = f.compat.imports.bind.bind(f.compat.imports);
    vi.spyOn(f.compat.imports, "bind").mockImplementationOnce(async (...args) => {
      await bind(...args);
      throw new Error("the answer was lost");
    });
    expect(await f.pass()).toMatchObject({ interrupted: 1 });
    expect(f.step("a").state).toBe("done");
    f.clock.at += HOLD_STALE_MS + 1;
    expect(await f.pass()).toMatchObject({ done: 0, interrupted: 0 });
    expect(await f.text("a")).toBe("x");
    expect(f.assets()).toHaveLength(1);
  });

  test("a bind that failed leaves nothing, and the next pass copies the object again", async () => {
    server.put("a", "x");
    const f = await importing();
    await f.queue("a");
    vi.spyOn(f.compat.imports, "bind").mockRejectedValueOnce(new Error("the database is away"));
    expect(await f.pass()).toMatchObject({ interrupted: 1 });
    expect(f.assets()).toEqual([]);
    f.clock.at += HOLD_STALE_MS + 1;
    expect(await f.pass()).toMatchObject({ done: 1 });
    expect(await f.text("a")).toBe("x");
  });

  test("a copy that would never end is given up for now", async () => {
    server.put("a", "x".repeat(1000));
    const f = await importing();
    server.be((req, res) => {
      if (req.method === "HEAD") return server.honest(req, res);
      res.writeHead(200, headersOf(server.objects.get("/old/a")!));
      const drip = setInterval(() => {
        f.clock.at += 3 * 60 * 1000;
        res.write("x");
      }, 5);
      res.on("close", () => clearInterval(drip));
    });
    await f.queue("a");
    expect(await f.pass()).toMatchObject({ retried: 1 });
    expect(f.step("a")).toMatchObject({ state: "queued", error: "too_slow" });
    expect(f.assets()).toEqual([]);
  });

  test("leaves nothing behind when the pass that takes over fails to remove it once", async () => {
    server.put("a", "x");
    const f = await importing();
    await f.queue("a");
    vi.spyOn(f.compat.imports, "bind").mockRejectedValueOnce(new Error("the database is away"));
    await f.pass();
    f.clock.at += HOLD_STALE_MS + 1;
    vi.spyOn(f.metadata, "find").mockRejectedValueOnce(new Error("the database is away"));
    expect(await f.pass()).toMatchObject({ interrupted: 1 });
    f.clock.at += HOLD_STALE_MS + 1;
    expect(await f.pass()).toMatchObject({ done: 1 });
    expect(f.assets()).toHaveLength(1);
  });

  test("and can never be cleaned up after ends as failed, and a retry still knows what it left", async () => {
    server.put("a", "x");
    const f = await importing();
    await f.queue("a");
    vi.spyOn(f.compat.imports, "bind").mockRejectedValueOnce(new Error("the database is away"));
    const release = vi.spyOn(f.compat, "releaseClaim").mockRejectedValue(new Error("the database is away"));
    await f.pass();
    release.mockRestore();
    const [left] = f.assets();
    const find = f.metadata.find.bind(f.metadata);
    const broken = vi.spyOn(f.metadata, "find").mockImplementation(async (id) => {
      if (id === left.id) throw new Error("the database is away");
      return find(id);
    });
    for (let i = 1; i <= MAX_IMPORT_ATTEMPTS; i++) {
      f.clock.at += HOLD_STALE_MS + 1;
      await f.pass();
    }
    expect(f.step("a")).toMatchObject({ state: "failed", error: "interrupted" });
    broken.mockRestore();
    await f.queue("a");
    expect(await f.pass()).toMatchObject({ done: 1 });
    expect(f.assets().map((a) => a.id)).not.toContain(left.id);
    expect(f.assets()).toHaveLength(1);
  });

  test("and whose removal took so long that a third took the step writes nothing", async () => {
    server.put("a", "x");
    const f = await importing();
    await f.queue("a");
    await f.compat.imports.claim(f.clock.at, f.clock.at + 1, "dead");
    f.clock.at += 1;
    const add = f.deps.pendingCleanup.add.bind(f.deps.pendingCleanup);
    vi.spyOn(f.deps.pendingCleanup, "add").mockImplementationOnce(async (prefix) => {
      await add(prefix);
      f.clock.at += HOLD_STALE_MS + 1;
      await f.compat.imports.claim(f.clock.at, f.clock.at + HOLD_STALE_MS, "third");
    });
    expect(await f.pass()).toMatchObject({ interrupted: 1, done: 0 });
    expect(server.requests).toEqual([]);
    expect(f.compat.imports.rows.get(`${media}\0a`)).toMatchObject({ state: "running", assetId: "third" });
  });

  test("again and again gives up instead of blocking the queue", async () => {
    const f = await importing();
    await f.queue("a");
    for (let i = 0; i < MAX_IMPORT_ATTEMPTS; i++) {
      await f.compat.imports.claim(f.clock.at, f.clock.at + 1, `dead${i}`);
      f.clock.at += 1;
    }
    await f.pass();
    expect(f.step("a")).toMatchObject({ state: "failed", error: "interrupted" });
  });
});

describe("a key that is an archive's content", () => {
  const FILE = "assets/aa/bb/report.pdf";
  const imported = async (f: Awaited<ReturnType<typeof importing>>, access: "public" | "restricted") => {
    await f.put(`${FILE}.7z`, "7z", { access });
    const asset = f.assets().find((a) => a.filename === "report.pdf.7z")!;
    await f.queue(`${FILE}.7z`);
    Object.assign(f.compat.imports.rows.get(`${media}\0${FILE}.7z`)!, { state: "done", assetId: asset.id });
  };

  test.each([["7z", []], ["zip", ["assets/aa/bb/one.txt"]]])("is not copied over a .%s that was written here after it was queued", async (ext, before) => {
    server.put(FILE, "private");
    const f = await importing();
    await f.queue(FILE);
    for (const key of before) await f.put(key, "x");
    await f.put(`${FILE}.${ext}`, zipOf("other.txt"), { access: "restricted" });
    await f.pass();
    expect(f.step(FILE)).toMatchObject({ state: "skipped", error: "archive" });
    expect(await f.text(FILE)).toBe("no_such_key");
  });

  test("is not bound when the archive is written while it is copied", async () => {
    server.put(FILE, "private");
    const f = await importing();
    server.be((req, res) => {
      if (req.method === "HEAD") return server.honest(req, res);
      void f.put(`${FILE}.7z`, "7z", { access: "restricted" }).then(() => server.honest(req, res));
    });
    await f.queue(FILE);
    await f.pass();
    f.clock.at += retryDelay(1);
    await f.pass();
    expect(f.step(FILE)).toMatchObject({ state: "skipped", error: "archive" });
    expect(f.assets().map((a) => a.filename)).toEqual(["report.pdf.7z"]);
  });

  test.each(["public", "restricted"] as const)("is as open as the archive when that was imported too: %s", async (access) => {
    server.put(FILE, "bytes");
    const f = await importing();
    await imported(f, access);
    await f.queue(FILE);
    expect(await f.pass()).toMatchObject({ done: 1 });
    expect(f.assets().find((a) => a.filename === "report.pdf")).toMatchObject({ access });
  });
});

test("a key in a folder whose asset is gone is tried again", async () => {
  server.put(PHOTO, "bytes");
  const f = await importing();
  await f.put("assets/aa/bb/one.txt", "x");
  f.metadata.assets.clear();
  await f.queue(PHOTO);
  await f.pass();
  expect(f.step(PHOTO)).toMatchObject({ state: "queued", error: "busy" });
});

describe("a pass is bounded", () => {
  test("in steps, in requests and in bytes", async () => {
    const f = await importing({}, 100);
    const keys = Array.from({ length: IMPORTS_PER_PASS + 2 }, (_, i) => `k${i}`);
    for (const key of keys) server.put(key, "x");
    await f.queue(...keys);
    expect(await f.pass(new SubrequestBudget(IMPORT_COST - 1))).toMatchObject({ done: 0 });
    expect(await f.pass(new SubrequestBudget(IMPORT_COST * 2))).toMatchObject({ done: 2 });
    expect(await f.pass()).toMatchObject({ done: IMPORTS_PER_PASS });
    server.put("big1", "x".repeat(30));
    server.put("big2", "x".repeat(30));
    await f.queue("big1", "big2");
    expect(await f.pass()).toMatchObject({ done: 1 });
  });

  test("and two at once copy an object once", async () => {
    server.put(PHOTO, "bytes");
    const f = await importing();
    await f.queue(PHOTO);
    const passes = await Promise.all([f.pass(), f.pass()]);
    expect(passes.map((p) => p.done).sort()).toEqual([0, 1]);
    expect(f.assets()).toHaveLength(1);
  });

  test("and does nothing where no upstream is set up", async () => {
    const f = await importing({ compatUpstreams: null });
    await f.queue("a");
    expect(await f.pass()).toMatchObject({ failed: 0, skipped: 0 });
    expect(f.step("a").state).toBe("queued");
  });
});
