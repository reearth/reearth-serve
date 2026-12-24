import { expect, test } from "vitest";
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
