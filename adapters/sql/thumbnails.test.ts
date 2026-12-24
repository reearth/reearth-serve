import { expect, test } from "vitest";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";
import { createSqliteClient } from "../memory/sqlite-node";
import { SqlMetadataStore, SqlVersionStore } from "./stores";
import { SqlThumbnailRows } from "./thumbnails";

const asset: AssetMetadata = { id: "a1", filename: "a.png", contentType: "image/png", size: 1, createdAt: 1, expiresAt: 0 };
const version: AssetVersion = { id: "v1", assetId: "a1", version: 0, filename: "a.png", contentType: "image/png", size: 1, createdAt: 1 };
const marker = { generatedAt: 5, sizes: ["xs" as const, "sm" as const] };

function stores() {
  const sql = createSqliteClient();
  return { metadata: new SqlMetadataStore(sql), versions: new SqlVersionStore(sql), rows: new SqlThumbnailRows(sql) };
}

test("adds the marker to a row with other system metadata, and to one with none", async () => {
  const { metadata, versions, rows } = stores();
  await metadata.save(asset, 0);
  await versions.save({ ...version, contentEncoding: "br", originalSize: 9, userMeta: { thumbnails: "mine" } });
  expect(await rows.record({ assetId: "a1" }, marker)).toBe(true);
  expect(await rows.record({ assetId: "a1", versionId: "v1" }, marker)).toBe(true);
  expect(await metadata.find("a1")).toMatchObject({ filename: "a.png", thumbnails: marker });
  expect(await versions.find("v1")).toMatchObject({ contentEncoding: "br", originalSize: 9, thumbnails: marker, userMeta: { thumbnails: "mine" } });
});

test("keeps metadata written after the row was read, and later writers keep the marker", async () => {
  const { metadata, versions, rows } = stores();
  await metadata.save(asset, 0);
  await versions.save(version);
  const hosting = { headers: [], redirects: [], warnings: ["late"] };
  await versions.update("v1", { hosting });
  await rows.record({ assetId: "a1", versionId: "v1" }, marker);
  await versions.update("v1", { hosting, status: "ready", userMeta: { a: 1 } });
  expect(await versions.find("v1")).toMatchObject({ hosting, thumbnails: marker });

  await rows.record({ assetId: "a1" }, marker);
  await metadata.updateExtraction({ ...(await metadata.find("a1"))!, fileCount: 3 });
  await metadata.update("a1", { description: "d", userMeta: { a: 1 } });
  expect(await metadata.find("a1")).toMatchObject({ fileCount: 3, thumbnails: marker });
});

test("never creates a row, and does not take a version for another asset's", async () => {
  const { metadata, versions, rows } = stores();
  await versions.save(version);
  expect(await rows.record({ assetId: "gone" }, marker)).toBe(false);
  expect(await rows.record({ assetId: "a1", versionId: "gone" }, marker)).toBe(false);
  expect(await rows.record({ assetId: "a2", versionId: "v1" }, marker)).toBe(false);
  expect(await metadata.find("gone")).toBeNull();
  expect((await versions.find("v1"))!.thumbnails).toBeUndefined();
});
