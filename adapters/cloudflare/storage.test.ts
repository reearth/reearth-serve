import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { R2FileStorage } from "./storage";

const stored = (customMetadata?: Record<string, string>) => ({
  get: async () => ({ body: new Blob(["x"]).stream(), size: 1, httpEtag: '"e"', httpMetadata: { contentEncoding: "gzip" }, customMetadata }),
}) as unknown as R2Bucket;

test.each([
  [{ "original-size": "5000" }, 5000],
  [{ "original-size": "many" }, undefined],
  [{}, undefined],
  [undefined, undefined],
])("an object with metadata %j has original size %s", async (metadata, size) => {
  const storage = new R2FileStorage(stored(metadata));
  expect((await storage.get("k"))!.originalSize).toBe(size);
  expect((await storage.get("k", { offset: 0, length: 1 }))!.originalSize).toBe(size);
});

afterEach(() => vi.unstubAllGlobals());

test.each([true, false])("the original size is stored with the object, with its hash declared: %s", async (declared) => {
  vi.stubGlobal("FixedLengthStream", class extends TransformStream { constructor() { super(); } });
  vi.stubGlobal("crypto", { DigestStream: NodeDigestStream });
  const put = vi.fn(async (_key: string, body: ReadableStream, _options: R2PutOptions) => void (await new Response(body).arrayBuffer()));
  const storage = new R2FileStorage({ put } as unknown as R2Bucket);
  const sha256 = createHash("sha256").update("x").digest("hex");
  const options = { contentEncoding: "gzip", ...(declared && { sha256 }) };
  expect(await storage.put("k", new Blob(["x"]).stream(), "text/plain", 1, { ...options, originalSize: 5000 })).toEqual({ sha256 });
  await storage.put("k", new Blob(["x"]).stream(), "text/plain", 1, options);
  const [sized, unsized] = put.mock.calls.map(([, , given]) => given);
  expect(sized).toMatchObject({ customMetadata: { "original-size": "5000" }, httpMetadata: { contentEncoding: "gzip" }, ...(declared && { sha256 }) });
  expect(unsized.customMetadata).toBeUndefined();
});

/** Stands in for the Workers class of that name. */
class NodeDigestStream extends WritableStream<Uint8Array> {
  readonly digest: Promise<ArrayBuffer>;
  constructor() {
    const hash = createHash("sha256");
    let done!: (digest: ArrayBuffer) => void;
    super({ write: (chunk) => void hash.update(chunk), close: () => done(new Uint8Array(hash.digest()).buffer) });
    this.digest = new Promise((resolve) => void (done = resolve));
  }
}
