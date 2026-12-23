import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import type { Layout } from "../asset/layout";
import { mainKey } from "../asset/layout";
import { locateMain } from "./locate";

test.each([
  [5, 5],
  [0, "unknown"],
  [undefined, "unknown"],
  [-5, "unknown"],
  [1.5, "unknown"],
  [2 ** 53, "unknown"],
])("an uploader's declared original size of %s is read as %s", async (declared, expected) => {
  const storage = new MemoryFileStorage();
  const layout = { root: "assets/a", filename: "a.txt", contentType: "text/plain", contentEncoding: "gzip", originalSize: declared } as unknown as Layout;
  const body = gzipSync("hello");
  await storage.put(mainKey(layout), new Blob([body]).stream(), "text/plain", body.byteLength);
  expect((await locateMain(storage, layout))?.originalSize).toBe(expected);
});
