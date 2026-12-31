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

test("the original size is stored with an object whose hash is declared", async () => {
  vi.stubGlobal("FixedLengthStream", class extends TransformStream { constructor() { super(); } });
  const put = vi.fn(async (_key: string, body: ReadableStream, _options: R2PutOptions) => void (await new Response(body).arrayBuffer()));
  const storage = new R2FileStorage({ put } as unknown as R2Bucket);
  const sha256 = createHash("sha256").update("x").digest("hex");
  const options = { contentEncoding: "gzip", sha256 };
  expect(await storage.put("k", new Blob(["x"]).stream(), "text/plain", 1, { ...options, originalSize: 5000 })).toEqual({ sha256 });
  await storage.put("k", new Blob(["x"]).stream(), "text/plain", 1, options);
  const [sized, unsized] = put.mock.calls.map(([, , given]) => given);
  expect(sized).toMatchObject({ customMetadata: { "original-size": "5000" }, httpMetadata: { contentEncoding: "gzip" }, sha256 });
  expect(unsized.customMetadata).toBeUndefined();
});

const failing = (message: string, size: number | null) => {
  const head = vi.fn(async () => size === null ? null : { size, httpEtag: '"e"', httpMetadata: { contentType: "text/plain" } });
  return { head, storage: new R2FileStorage({ get: async () => { throw new Error(message); }, head } as unknown as R2Bucket) };
};
const NOT_SATISFIABLE = "get: The requested range is not satisfiable (10039)";

test.each([[10, 10], [50, 10], [0, 0]])("a range that R2 refuses because it starts at %i of %i bytes is empty", async (offset, size) => {
  const file = (await failing(NOT_SATISFIABLE, size).storage.get("k", { offset, length: 5 }))!;
  expect(file).toMatchObject({ size, etag: '"e"', contentType: "text/plain", range: { offset: size, length: 0, totalSize: size } });
  expect(await new Response(file.body).text()).toBe("");
});

test("a range that R2 refuses of an object deleted since is null", async () => {
  expect(await failing(NOT_SATISFIABLE, null).storage.get("k", { offset: 50, length: 5 })).toBeNull();
});

test.each(["get: Unspecified error (0)", "Network connection lost."])("the error %j of a range inside the object is passed on", async (message) => {
  await expect(failing(message, 10).storage.get("k", { offset: 9, length: 5 })).rejects.toThrow(message);
});

test("a range of a store that fails altogether is passed on with its own error", async () => {
  const { storage, head } = failing("Network connection lost.", 10);
  head.mockRejectedValueOnce(new Error("another"));
  await expect(storage.get("k", { offset: 50, length: 5 })).rejects.toThrow("Network connection lost.");
});
