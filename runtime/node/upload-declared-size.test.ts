// A presigned URL does not limit how much a client stores under it, so the
// completion compares the stored size with the declared one.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { sweepBlobs } from "../../core/blob/usecase";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const DECLARED = 10;
const TOO_LARGE = { error: "The uploaded file is larger than its declared size; nothing was stored" };

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let caller: string;

async function call(method: string, path: string, body?: object): Promise<Response> {
  const res = await app.fetch(new Request(`http://localhost${path}`, {
    method,
    ...(body && { body: JSON.stringify(body) }),
    headers: { ...(body && { "Content-Type": "application/json" }), ...(caller && { "X-Session-Id": caller }) },
  }));
  caller ||= res.headers.get("X-Session-Id") ?? "";
  return res;
}

const keyOf = (id: string) => `assets/${id}/f.txt`;
const store = (id: string, body: Uint8Array | string, contentEncoding?: string) => {
  const bytes = Buffer.from(body);
  return runtime.deps.storage.put(keyOf(id), new Blob([bytes]).stream(), "text/plain", bytes.length, contentEncoding ? { contentEncoding } : undefined);
};
const complete = (id: string, body?: object) => call("POST", `/api/v1/assets/uploads/${id}/complete`, body);

const hashOf = (body: Uint8Array | string) => createHash("sha256").update(body).digest("hex");
/** A single PUT must declare a hash. A file that is too large is refused before the hash is compared. */
const ANY_HASH = "a".repeat(64);

async function open(options: { partCount?: number; size?: number; sha256?: string; contentEncoding?: string } = {}): Promise<string> {
  const res = await call("POST", "/api/v1/assets/uploads", { filename: "f.txt", contentType: "text/plain", size: DECLARED, contentEncoding: "identity", ...(!options.partCount && { sha256: ANY_HASH }), ...options });
  expect(res.status).toBe(201);
  return ((await res.json()) as { uploadId: string }).uploadId;
}

const sweepAfterExpiry = () => {
  const { blobRefs, storage, cache } = runtime.deps;
  return sweepBlobs({ blobRefs, storage, cache }, new SubrequestBudget(1000), Date.now() + 3 * BLOB_GRACE_MS);
};

async function expectRefused(res: Response) {
  expect(res.status).toBe(422);
  expect(await res.json()).toEqual(TOO_LARGE);
}

describe.each(["true", "false"])("BLOB_STORAGE_ENABLED=%s", (blobStorage) => {
  beforeEach(() => {
    runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: blobStorage });
    runtime.deps.presignedUrls = {
      generatePutUrl: async (key) => ({ url: `https://store.example/${key}`, headers: {} }),
      createMultipartUpload: async () => "mp-1",
      generateUploadPartUrl: async (key, _id, part) => `https://store.example/${key}?part=${part}`,
      completeMultipartUpload: async (key) => { await store(key.split("/")[1], "x".repeat(DECLARED + 1)); },
      abortMultipartUpload: async () => {},
    };
    app = createApp(runtime.deps);
    caller = "";
  });

  test("a file larger than declared is refused and deleted", async () => {
    const id = await open();
    await store(id, "x".repeat(DECLARED + 1));
    await expectRefused(await complete(id));
    expect(await runtime.deps.metadata.find(id)).toBeNull();
    await sweepAfterExpiry();
    expect(await runtime.deps.storage.head(keyOf(id))).toBeNull();
  });

  test("a retry gets the same answer, also after the file was replaced or deleted", async () => {
    const id = await open();
    await store(id, "x".repeat(DECLARED + 1));
    await expectRefused(await complete(id));
    await expectRefused(await complete(id));
    await store(id, "x".repeat(DECLARED));
    await expectRefused(await complete(id));
    await runtime.deps.storage.delete(keyOf(id));
    await expectRefused(await complete(id));
    expect(await runtime.deps.metadata.find(id)).toBeNull();
  });

  test("the answer does not depend on recording it", async () => {
    const id = await open();
    await store(id, "x".repeat(DECLARED + 1));
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    vi.spyOn(runtime.deps.uploadSessions, "save").mockRejectedValueOnce(new Error("too many writes"));
    await expectRefused(await complete(id));
    await expectRefused(await complete(id));
  });

  test("a file that is too large and has another hash gets the same answer twice", async () => {
    const id = await open({ sha256: "a".repeat(64) });
    const body = "x".repeat(DECLARED + 1);
    await runtime.deps.storage.put(keyOf(id), new Blob([body]).stream(), "text/plain", body.length, { sha256: hashOf(body) });
    await expectRefused(await complete(id));
    await expectRefused(await complete(id));
  });

  test("a multipart upload is refused and deleted too", async () => {
    const id = await open({ partCount: 2 });
    const parts = { parts: [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }] };
    await expectRefused(await complete(id, parts));
    await expectRefused(await complete(id, parts));
    await sweepAfterExpiry();
    expect(await runtime.deps.storage.head(keyOf(id))).toBeNull();
  });

  test("a refusal leaves the file of a completion that was faster", async () => {
    const id = await open({ sha256: hashOf("x".repeat(DECLARED)) });
    await store(id, "x".repeat(DECLARED));
    const { storage } = runtime.deps;
    const head = storage.head.bind(storage);
    let first = true;
    storage.head = async (key) => {
      if (first) {
        first = false;
        expect((await complete(id)).status).toBe(201);
        return { ...(await head(key))!, size: DECLARED + 1 };
      }
      return head(key);
    };
    expect((await complete(id)).status).toBe(201);
    await sweepAfterExpiry();
    expect(await head(keyOf(id))).toMatchObject({ size: DECLARED });
  });

  test("a refusal leaves the same bytes that another asset holds", async () => {
    const body = "x".repeat(DECLARED + 1);
    const sha256 = hashOf(body);
    const other = await open({ size: body.length, sha256 });
    await store(other, body);
    expect((await complete(other)).status).toBe(201);
    const id = await open({ sha256 });
    await store(id, body);
    await expectRefused(await complete(id));
    await sweepAfterExpiry();
    expect(await runtime.deps.storage.head(keyOf(id))).toBeNull();
    expect(await (await call("GET", `/files/${other}/f.txt`)).text()).toBe(body);
  });

  test.each([["as large as declared", DECLARED], ["smaller than declared", DECLARED - 1]])("a file %s is accepted", async (_name, size) => {
    const id = await open({ sha256: hashOf("x".repeat(size)) });
    await store(id, "x".repeat(size));
    expect((await complete(id)).status).toBe(201);
  });

  test("a gzip upload declares the size before compression, and may be a little larger", async () => {
    const body = gzipSync("x".repeat(DECLARED));
    const small = await open({ contentEncoding: "gzip", sha256: hashOf(body) });
    expect(body.length).toBeGreaterThan(DECLARED);
    await store(small, body, "gzip");
    expect((await complete(small)).status).toBe(201);

    const large = await open({ contentEncoding: "gzip" });
    await store(large, Buffer.concat([body, Buffer.alloc(5000)]), "gzip");
    await expectRefused(await complete(large));
  });
});
