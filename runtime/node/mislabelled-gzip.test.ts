import { withDetail } from "../../core/errors.testing";
// A file labelled gzip is served by decoding it, so its bytes must be gzip.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { createApp } from "../../core/app";
import { storageKey } from "../../core/asset/usecase/shared";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { sweepBlobs } from "../../core/blob/usecase";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const TEXT = JSON.stringify({ items: Array.from({ length: 200 }, (_, id) => ({ id })) });
const PLAIN = new TextEncoder().encode(TEXT);
const GZIP = new Uint8Array(gzipSync(PLAIN));
const REFUSAL = withDetail("Content-Encoding is gzip, but the content is not gzip data");

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let session: Record<string, string>;

function start(env: Record<string, string> = {}) {
  runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", ...env });
  runtime.deps.presignedUrls = {
    generatePutUrl: async (key) => ({ url: `https://storage.example.test/${key}`, headers: {} }),
    createMultipartUpload: async () => "multipart-1",
    generateUploadPartUrl: async (key, _id, part) => `https://storage.example.test/${key}?partNumber=${part}`,
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
  };
  app = createApp(runtime.deps);
  session = {};
}
beforeEach(() => start());

async function call(method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) {
  const res = await app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { ...session, ...headers }, ...(body !== undefined && { body, duplex: "half" }),
  } as RequestInit));
  const id = res.headers.get("X-Session-Id");
  if (id) session = { "X-Session-Id": id };
  return res;
}

const chunked = (bytes: Uint8Array, size: number) => new ReadableStream<Uint8Array>({
  start(c) {
    for (let at = 0; at < bytes.length; at += size) c.enqueue(bytes.slice(at, at + size));
    c.close();
  },
});

const upload = (path: string, bytes: Uint8Array, headers: Record<string, string> = {}, body: BodyInit = bytes as BodyInit) =>
  call("POST", path, {
    "X-Filename": "data.json", "Content-Type": "application/json", "Content-Encoding": "gzip",
    "Content-Length": String(bytes.length), "X-Original-Size": String(PLAIN.length), ...headers,
  }, body);

const storedKeys = async () => (await runtime.deps.storage.list("")).keys;
/** What is left once the sweep has deleted every object that no row uses. */
async function keptKeys() {
  const { blobRefs, storage } = runtime.deps;
  await sweepBlobs({ blobRefs, storage, cache: new MemoryKeyValue() }, new SubrequestBudget(1000), Date.now() + 3 * BLOB_GRACE_MS);
  return storedKeys();
}

async function read(id: string, headers: Record<string, string> = {}, method = "GET") {
  return call(method, `/files/${id}/data.json`, { "Accept-Encoding": "identity", ...headers });
}

describe("a direct upload labelled gzip", () => {
  test.each([
    ["plain text", PLAIN],
    ["one byte", PLAIN.slice(0, 1)],
    ["only the start of the gzip signature", GZIP.slice(0, 2)],
    ["a zlib stream", new Uint8Array([0x78, 0x9c, 0x03, 0x00])],
  ])("is refused with 400 and stores nothing when its body is %s", async (_, bytes) => {
    const res = await upload("/api/v1/assets", bytes);
    expect([res.status, await res.json()]).toEqual([400, REFUSAL]);
    expect(await storedKeys()).toEqual([]);
  });

  test.each([1, 2, 7, 1 << 20])("is stored byte for byte when gzip arrives in chunks of %i", async (size) => {
    const res = await upload("/api/v1/assets", GZIP, {}, chunked(GZIP, size));
    expect(res.status).toBe(201);
    const { asset } = await res.json() as { asset: { id: string; size: number } };
    expect(asset.size).toBe(GZIP.length);
    const stored = await read(asset.id, { "Accept-Encoding": "gzip" });
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(GZIP);
    expect(await (await read(asset.id)).text()).toBe(TEXT);
  });

  test("that ends before its Content-Length is still refused for its length", async () => {
    const res = await upload("/api/v1/assets", GZIP, { "Content-Length": String(GZIP.length + 5) });
    expect(res.status).toBe(400);
    expect((await res.json() as { detail: string }).detail).toContain("Content-Length");
  });

  test("leaves a plain upload without the label alone", async () => {
    const res = await call("POST", "/api/v1/assets", {
      "X-Filename": "data.json", "Content-Type": "application/json", "Content-Length": String(PLAIN.length),
    }, PLAIN);
    expect(res.status).toBe(201);
  });
});

test("a new version labelled gzip is refused when its body is not, and the current one stays", async () => {
  const first = await upload("/api/v1/assets", GZIP);
  const { asset } = await first.json() as { asset: { id: string } };
  const before = await storedKeys();
  const refused = await upload(`/api/v1/assets/${asset.id}`, PLAIN);
  expect([refused.status, await refused.json()]).toEqual([400, REFUSAL]);
  expect(await storedKeys()).toEqual(before);
  expect(await (await read(asset.id)).text()).toBe(TEXT);
  expect((await upload(`/api/v1/assets/${asset.id}`, GZIP)).status).toBe(201);
});

async function begin(bytes: Uint8Array, contentEncoding: string | undefined, { partCount, sha256 }: { partCount?: number; sha256?: string } = {}) {
  const res = await call("POST", "/api/v1/assets/uploads", { "Content-Type": "application/json" },
    JSON.stringify({ filename: "data.json", contentType: "application/json", size: PLAIN.length, ...(partCount && { partCount }), sha256: sha256 ?? "0".repeat(64) }));
  expect(res.status).toBe(201);
  const { uploadId } = await res.json() as { uploadId: string };
  if (!sha256) {
    // Older releases could start a session without a hash.
    const { uploadSessions } = runtime.deps;
    const { sha256: _, blobScope: __, ...undeclared } = (await uploadSessions.find(uploadId))!;
    await uploadSessions.save(undeclared, 3600);
  }
  const put = async () => {
    await runtime.deps.storage.put(
      storageKey(uploadId, "data.json"), chunked(bytes, 1 << 20), "application/json", bytes.length,
      contentEncoding ? { contentEncoding } : undefined,
    );
  };
  if (partCount) runtime.deps.presignedUrls!.completeMultipartUpload = put;
  else await put();
  return uploadId;
}
const complete = (id: string, parts?: object[]) => call("POST", `/api/v1/assets/uploads/${id}/complete`,
  parts ? { "Content-Type": "application/json" } : {}, parts && JSON.stringify({ parts }));

describe("completing a presigned upload", () => {
  test.each([["plain text", PLAIN], ["two bytes", GZIP.slice(0, 2)], ["nothing", new Uint8Array(0)]])(
    "is refused with 400 when the stored object is labelled gzip and holds %s, and the object is gone", async (_, bytes) => {
      const id = await begin(bytes, "gzip");
      const res = await complete(id);
      expect([res.status, await res.json()]).toEqual([400, REFUSAL]);
      // No other completion of this session can use the object any more.
      expect(await runtime.deps.blobRefs.find(storageKey(id, "data.json"))).toMatchObject({ state: "cancelled" });
      expect(await keptKeys()).toEqual([]);
      expect((await call("GET", `/api/v1/assets/${id}`)).status).toBe(404);
      const again = await complete(id);
      expect([again.status, await again.json()]).toEqual([400, REFUSAL]);
    });

  test("is refused the same way for a multipart upload", async () => {
    const id = await begin(PLAIN, "gzip", { partCount: 2 });
    const res = await complete(id, [{ partNumber: 1, etag: '"e"' }]);
    expect([res.status, await res.json()]).toEqual([400, REFUSAL]);
    expect(await keptKeys()).toEqual([]);
  });

  // A file over 1 GiB is too large to compress in memory, so clients send it as it is.
  test.each([[1024 ** 3, "gzip"], [1024 ** 3 + 1, undefined]])("asks for gzip in parts up to 1 GiB: %i bytes", async (size, label) => {
    const created = vi.spyOn(runtime.deps.presignedUrls!, "createMultipartUpload");
    const res = await call("POST", "/api/v1/assets/uploads", { "Content-Type": "application/json" },
      JSON.stringify({ filename: "data.json", contentType: "application/json", size, partCount: 11 }));
    expect((await res.json() as { contentEncoding?: string }).contentEncoding).toBe(label);
    expect(created.mock.calls[0]![2]?.contentEncoding).toBe(label);
  });

  test("keeps an object that was replaced and completed while the first one was checked", async () => {
    const id = await begin(PLAIN, "gzip");
    const { storage } = runtime.deps;
    const get = storage.get.bind(storage);
    vi.spyOn(storage, "get").mockImplementationOnce(async (key, range) => {
      const mislabelled = await get(key, range);
      await storage.put(key, chunked(GZIP, 1 << 20), "application/json", GZIP.length, { contentEncoding: "gzip" });
      expect((await complete(id)).status).toBe(201);
      return mislabelled;
    });
    expect((await complete(id)).status).toBe(201);
    expect(await keptKeys()).toEqual([storageKey(id, "data.json")]);
    expect(await (await read(id)).text()).toBe(TEXT);
  });

  test("a second completion with better bytes is kept when it ends before the first closes the upload", async () => {
    const id = await begin(PLAIN, "gzip");
    const { storage, blobRefs } = runtime.deps;
    const key = storageKey(id, "data.json");
    const cancel = blobRefs.cancel.bind(blobRefs);
    vi.spyOn(blobRefs, "cancel").mockImplementationOnce(async (...args) => {
      await storage.put(key, chunked(GZIP, 1 << 20), "application/json", GZIP.length, { contentEncoding: "gzip" });
      expect((await complete(id)).status).toBe(201);
      return cancel(...args);
    });
    expect((await complete(id)).status).toBe(201);
    expect(await keptKeys()).toEqual([key]);
    expect(await (await read(id)).text()).toBe(TEXT);
  });

  test("a second completion with better bytes gets no row once the first has closed the upload", async () => {
    const id = await begin(PLAIN, "gzip");
    const { storage, uploadSessions } = runtime.deps;
    const save = uploadSessions.save.bind(uploadSessions);
    // The session is still readable without the refusal while that is recorded.
    vi.spyOn(uploadSessions, "save").mockImplementationOnce(async (...args) => {
      await storage.put(storageKey(id, "data.json"), chunked(GZIP, 1 << 20), "application/json", GZIP.length, { contentEncoding: "gzip" });
      expect((await complete(id)).status).toBe(404);
      return save(...args);
    });
    expect((await complete(id)).status).toBe(400);
    expect((await call("GET", `/api/v1/assets/${id}`)).status).toBe(404);
    expect(await keptKeys()).toEqual([]);
  });

  test.each([["gzip data labelled gzip", GZIP, "gzip"], ["plain data without the label", PLAIN, undefined]] as const)(
    "creates the asset for %s", async (_, bytes, label) => {
      const id = await begin(bytes, label);
      expect((await complete(id)).status).toBe(201);
      expect(await (await read(id)).text()).toBe(TEXT);
    });
});

describe.each(["false", "true"])("a mislabelled upload with the right declared hash, storage by hash %s", (setting) => {
  const sha256 = createHash("sha256").update(PLAIN).digest("hex");
  const assets = async () => (await runtime.deps.metadata.list({ scope: { kind: "session", sessionId: session["X-Session-Id"]! } })).items;
  beforeEach(() => start({ BLOB_STORAGE_ENABLED: setting }));

  const uploads: [string, () => Promise<Response>][] = [
    ["direct", () => upload("/api/v1/assets", PLAIN, { "X-Content-SHA256": sha256 })],
    ["presigned", async () => complete(await begin(PLAIN, "gzip", { sha256 }))],
    ["multipart", async () => complete(await begin(PLAIN, "gzip", { sha256, partCount: 2 }), [{ partNumber: 1, etag: '"e"' }])],
  ];

  test.each(uploads)("%s: is refused with 400, has no row and leaves nothing", async (_, send) => {
    const res = await send();
    expect([res.status, await res.json()]).toEqual([400, REFUSAL]);
    expect(await assets()).toEqual([]);
    expect(await keptKeys()).toEqual([]);
  });

  test.each(uploads)("%s: is refused the same way when the same bytes are stored already, and leaves those alone", async (_, send) => {
    const held = await call("POST", "/api/v1/assets", {
      "X-Filename": "data.json", "Content-Type": "application/json", "Content-Length": String(PLAIN.length), "X-Content-SHA256": sha256,
    }, PLAIN);
    expect(held.status).toBe(201);
    const { asset } = await held.json() as { asset: { id: string } };
    const before = await storedKeys();

    const res = await send();
    expect([res.status, await res.json()]).toEqual([400, REFUSAL]);
    expect((await assets()).map(({ id }) => id)).toEqual([asset.id]);
    expect(await keptKeys()).toEqual(before);
    expect(await (await read(asset.id)).text()).toBe(TEXT);
  });

  test("a new version is refused with 400 and leaves nothing", async () => {
    const { asset } = await (await upload("/api/v1/assets", GZIP)).json() as { asset: { id: string } };
    const before = await storedKeys();
    const res = await upload(`/api/v1/assets/${asset.id}`, PLAIN, { "X-Content-SHA256": sha256 });
    expect([res.status, await res.json()]).toEqual([400, REFUSAL]);
    expect((await runtime.deps.versions.findByAssetId(asset.id)).items).toEqual([]);
    expect(await keptKeys()).toEqual(before);
  });
});

describe("a stored file labelled gzip that cannot be decoded", () => {
  async function stored(bytes: Uint8Array) {
    const { asset } = await (await upload("/api/v1/assets", GZIP)).json() as { asset: { id: string } };
    await runtime.deps.storage.put(storageKey(asset.id, "data.json"), chunked(bytes, 1 << 20), "application/json", bytes.length, { contentEncoding: "gzip" });
    return asset.id;
  }
  const damaged = Uint8Array.from(GZIP, (b, i) => (i >= 10 && i < 40 ? 0xff : b));

  test.each([
    ["GET", "plain text", PLAIN, {}],
    ["GET", "gzip damaged at its start", damaged, {}],
    ["GET", "plain text, for a range", PLAIN, { Range: "bytes=0-9" }],
    ["HEAD", "plain text", PLAIN, {}],
  ] as const)("answers %s with 502 when it holds %s", async (method, _, bytes, headers) => {
    const res = await read(await stored(bytes), headers, method);
    expect(res.status).toBe(502);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("ETag")).toBeNull();
    expect(res.headers.get("Content-Range")).toBeNull();
    if (method === "GET") expect(await res.json()).toEqual({ error: "The stored file could not be read and decoded" });
  });

  test("still answers a range past the end with 416", async () => {
    expect((await read(await stored(PLAIN), { Range: "bytes=999999-" })).status).toBe(416);
  });
});

test("an empty file stored as gzip reads as empty", async () => {
  const { asset } = await (await upload("/api/v1/assets", new Uint8Array(gzipSync("")), { "X-Original-Size": "0" })).json() as { asset: { id: string } };
  const res = await read(asset.id);
  expect([res.status, await res.text()]).toEqual([200, ""]);
});
