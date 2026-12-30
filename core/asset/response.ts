/**
 * Asset and version rows as the API shows them.
 *
 * The rows carry fields that are not part of the API (`sessionId`, ADR-002,
 * `blobKey` and `storeEtag`, ADR-017 §3 and §4). Every route that sends an
 * asset or a version passes it through here, and only the fields its schema
 * names go out, so where the bytes live stays an implementation detail. For the
 * same reason `container.index` and `container.pack` name the format of the object
 * and not its key: the key of a shared blob would show which rows have the same
 * bytes. The stored
 * `contentType` is normalized on the way out, as every response header is.
 */
import {
  assetMetadataSchema, assetVersionSchema,
  type AssetMetadata as ApiAssetMetadata, type AssetVersion as ApiAssetVersion,
} from "../../shared/api";
import { storedMediaType } from "../file/media-type";
import type { AssetMetadata, AssetVersion, ContainerMeta } from "./model";

const ZIP_INDEX_FORMAT = "container.v1";
const TAR_INDEX_FORMAT = "container.v2";
const PACK_FORMAT = "pack.v1";

function containerResponse(container: ContainerMeta | undefined): { container?: ContainerMeta } {
  if (!container) return {};
  if ("format" in container) {
    return { container: { ...container, index: TAR_INDEX_FORMAT, ...(container.pack && { pack: PACK_FORMAT }) } };
  }
  return { container: "index" in container ? { ...container, index: ZIP_INDEX_FORMAT } : container };
}

function keepPublic<T extends { originalSize?: number }>(schema: { shape: object }, fields: T): T {
  const size = fields.originalSize;
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) delete fields.originalSize;
  // Nulls inside userMeta belong to the caller.
  for (const key in fields) {
    if (fields[key] === null || !Object.hasOwn(schema.shape, key)) delete fields[key];
  }
  return fields;
}

export function toVersionResponse(version: AssetVersion): ApiAssetVersion {
  return keepPublic(assetVersionSchema, { ...version, contentType: storedMediaType(version.contentType), ...containerResponse(version.container) });
}

export function toAssetResponse(asset: AssetMetadata): ApiAssetMetadata {
  const { originalDeleted, currentVersion, expiresAt, ...rest } = asset;
  if (originalDeleted) {
    delete rest.integrity;
    delete rest.thumbnails;
  }
  return keepPublic<ApiAssetMetadata>(assetMetadataSchema, {
    // A new upload has not yet passed through the stored row defaults.
    access: "public",
    spa: false,
    ...rest,
    ...(expiresAt > 0 && { expiresAt: Math.min(Math.ceil(expiresAt), Number.MAX_SAFE_INTEGER) }),
    contentType: storedMediaType(asset.contentType),
    ...containerResponse(asset.container),
    ...(currentVersion && { currentVersion: toVersionResponse(currentVersion) }),
  });
}

/** An upload result (`{ asset, url, siteUrl? }`) with its asset projected. */
export function toUploadResponse<T extends { asset: AssetMetadata }>(result: T): Omit<T, "asset"> & { asset: ApiAssetMetadata } {
  return { ...result, asset: toAssetResponse(result.asset) };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test.each([
    [1_760_000_000_000.5, 1_760_000_000_001],
    [0.5, 1],
    [0.25, 1],
    [42, 42],
    [1e19, Number.MAX_SAFE_INTEGER],
  ])("asset responses show stored expiry %s as %s milliseconds", (expiresAt, expected) => {
    const asset: AssetMetadata = { id: "a", filename: "a", contentType: "text/plain", size: 1, createdAt: 0, expiresAt };
    expect(toAssetResponse(asset).expiresAt).toBe(expected);
    expect(asset.expiresAt).toBe(expiresAt);
  });

  test("a negative expiry is omitted", () => {
    expect(toAssetResponse({ id: "a", filename: "a", contentType: "text/plain", size: 1, createdAt: 0, expiresAt: -0.5 }))
      .not.toHaveProperty("expiresAt");
  });

  test.each([-1, 0.5, 2 ** 53, 1e19, NaN, 0, Number.MAX_SAFE_INTEGER])("original size hint %s in asset and version responses", (originalSize) => {
    const fields = { filename: "a", contentType: "text/plain", size: 1, createdAt: 0, originalSize };
    const version = { ...fields, id: "v", assetId: "a", version: 1 };
    const asset = { ...fields, id: "a", expiresAt: 0, currentVersion: version };
    const shown = toAssetResponse(asset);
    for (const item of [shown, shown.currentVersion, toVersionResponse(version)]) {
      if (originalSize === 0 || originalSize === Number.MAX_SAFE_INTEGER) expect(item).toHaveProperty("originalSize", originalSize);
      else expect(item).not.toHaveProperty("originalSize");
    }
    expect(asset.originalSize).toBe(originalSize);
    expect(version.originalSize).toBe(originalSize);
  });

  test("responses name the format of a container index and not its key", () => {
    const container = (index: string) => ({ index, directory: { offset: 1, size: 2 }, rootPrefix: "" });
    const version: AssetVersion = {
      id: "v1", assetId: "a1", version: 2, filename: "f.zip", contentType: "t", size: 1, createdAt: 1, container: container("blobs/w1/x/r.container.v1"),
    };
    const asset: AssetMetadata = {
      id: "a1", filename: "f.zip", contentType: "t", size: 1, createdAt: 1, expiresAt: 0, container: container("assets/a1/_archive/container.v1"), currentVersion: version,
    };
    const shown = toAssetResponse(asset);
    expect(shown.container).toEqual(container("container.v1"));
    expect(shown.currentVersion?.container).toEqual(container("container.v1"));
    const skipped = { skipped: "small" as const, directory: { offset: 1, size: 2 }, rootPrefix: "" };
    expect(toVersionResponse({ ...version, container: skipped }).container).toEqual(skipped);
    const packed = { format: "pack" as const, entryCount: 3, rootPrefix: "" };
    const stored = { ...packed, index: "assets/a1/v/v1/_archive/container.v2", pack: "assets/a1/v/v1/_archive/pack.v1" };
    expect(toVersionResponse({ ...version, container: stored }).container).toEqual({ ...packed, index: "container.v2", pack: "pack.v1" });
    const tar = { format: "tar" as const, entryCount: 3, rootPrefix: "" };
    expect(toVersionResponse({ ...version, container: { ...tar, index: "assets/a1/_archive/container.v2" } }).container).toEqual({ ...tar, index: "container.v2" });
  });

  test("responses drop the ledger fields from the asset and its current version", () => {
    const version: AssetVersion = {
      id: "v1", assetId: "a1", version: 2, filename: "f", contentType: "t", size: 1, createdAt: 1, blobKey: "blobs/w1/x", storeEtag: '"t"',
    };
    const asset: AssetMetadata = {
      id: "a1", filename: "f", contentType: "t", size: 1, createdAt: 1, expiresAt: 0, blobKey: "blobs/w1/y",
      currentVersion: version,
    };
    const shown = toAssetResponse(asset);
    expect(shown).not.toHaveProperty("expiresAt");
    expect(shown).not.toHaveProperty("blobKey");
    expect(shown.currentVersion).not.toHaveProperty("blobKey");
    expect(shown.currentVersion).not.toHaveProperty("storeEtag");
    expect(shown.currentVersion?.id).toBe("v1");
    expect(toVersionResponse(version)).not.toHaveProperty("blobKey");
    expect(toUploadResponse({ asset, url: "u" })).toEqual({ asset: shown, url: "u" });
  });
}
