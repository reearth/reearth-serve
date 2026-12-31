import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { fixture, SINGLE_FILE_ID } from "../../adapters/memory/fixture";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import type { Layout } from "../asset/layout";
import { locateMain } from "./locate";

const BODY = gzipSync("hello");

test.each([
  [5, 5],
  [0, "unknown"],
  [undefined, "unknown"],
  [-5, "unknown"],
  [1.5, "unknown"],
  [2 ** 53, "unknown"],
  [BODY.byteLength * 1032, BODY.byteLength * 1032],
  [BODY.byteLength * 1032 + 1, "unknown"],
])("an uploader's declared original size of %s is read as %s", async (declared, expected) => {
  const storage = new MemoryFileStorage();
  const layout = { root: "assets/a", filename: "a.txt", contentType: "text/plain", contentEncoding: "gzip", originalSize: declared } as unknown as Layout;
  await storage.put(layout.originalKey, new Blob([BODY]).stream(), "text/plain", BODY.byteLength);
  expect((await locateMain(storage, layout, { range: null, ifRange: undefined }))?.originalSize).toBe(expected);
});

const ZEROS = 1024 * 1024;

test.each([
  ["what the file holds", ZEROS, 206, `bytes 0-0/${ZEROS}`],
  ["more than gzip can hold in it", Number.MAX_SAFE_INTEGER, 200, null],
])("a range of a gzip upload whose uploader declared %s", async (_, declared, status, contentRange) => {
  const body = gzipSync(new Uint8Array(ZEROS), { level: 9 });
  const { app, metadata, storage } = await fixture();
  const { type: _type, ...asset } = metadata.assets.get(SINGLE_FILE_ID)!;
  metadata.assets.set(SINGLE_FILE_ID, { ...asset, contentEncoding: "gzip", size: body.byteLength, originalSize: declared });
  await storage.put(`assets/${SINGLE_FILE_ID}/${asset.filename}`, new Blob([body]).stream(), asset.contentType, body.byteLength, { contentEncoding: "gzip" });
  const res = await app.request(`/files/${SINGLE_FILE_ID}`, { headers: { Range: "bytes=0-0" } });
  expect([res.status, res.headers.get("Content-Range")]).toEqual([status, contentRange]);
  expect((await res.arrayBuffer()).byteLength).toBe(status === 206 ? 1 : ZEROS);
});
