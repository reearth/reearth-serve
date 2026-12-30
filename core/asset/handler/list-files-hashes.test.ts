import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { ASSET_ID, VERSION_ID } from "../../../adapters/memory/fixture";
import { siteFixture } from "../../../adapters/memory/site-fixture";
import { fileEntrySchema } from "../../../shared/openapi";

const ZIP = new Uint8Array(readFileSync(new URL("../../../scripts/fixtures/zip/data/deflate.zip", import.meta.url)));
const ROOT = `assets/${ASSET_ID}/v/${VERSION_ID}`;

const hashed = {
  path: "dir/a.json", size: 6600, contentType: "application/json", contentEncoding: "gzip", hash: "md5:00112233445566778899aabbccddeeff",
  sha256: "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae", integrity: "verified",
};
const unhashed = { path: "dir/b.txt", size: 1, contentType: "text/plain; charset=utf-8", hash: "md5:0cc175b9c0f1b6a831c399e269772661" };

async function zipAsset(manifest?: object[]) {
  const f = await siteFixture();
  const version = f.versions.versions.get(VERSION_ID)!;
  f.versions.versions.set(VERSION_ID, { ...version, filename: "deflate.zip", size: ZIP.byteLength, status: manifest ? "ready" : "pending", fileCount: manifest?.length, archiveFormat: "zip" });
  await f.storage.put(`${ROOT}/deflate.zip`, new Blob([ZIP]).stream(), "application/zip", ZIP.byteLength);
  if (manifest) {
    const body = new Blob([manifest.map((e) => `${JSON.stringify(e)}\n`).join("")]);
    await f.storage.put(`${ROOT}/_archive/_manifest.jsonl`, body.stream(), "application/x-ndjson", body.size);
  }
  return f;
}

async function listing(f: Awaited<ReturnType<typeof zipAsset>>, query = "") {
  const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/files${query}`, { headers: f.auth });
  expect(res.status).toBe(200);
  return (await res.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

describe("hashes in GET /api/v1/assets/:id/files for an archive", () => {
  test.each(["", "?prefix=dir/"])("an extracted entry has sha256 and integrity, as a single file does (query %j)", async (query) => {
    const lines = await listing(await zipAsset([hashed]), query);
    expect(lines).toEqual([hashed]);
    expect(fileEntrySchema.parse(lines[0])).toEqual(hashed);
  });

  test("a manifest without them still lists, and one manifest may mix both", async () => {
    expect(await listing(await zipAsset([unhashed]))).toEqual([unhashed]);
    const lines = await listing(await zipAsset([hashed, unhashed]), "?prefix=dir/b");
    expect(lines).toEqual([unhashed]);
    expect(fileEntrySchema.parse(lines[0])).toEqual(unhashed);
  });

  test("a zip entry listed in place has a crc32 and no sha256 or integrity", async () => {
    const lines = await listing(await zipAsset());
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.hash).toMatch(/^crc32:/);
      expect(line).not.toHaveProperty("sha256");
      expect(line).not.toHaveProperty("integrity");
    }
  });
});
