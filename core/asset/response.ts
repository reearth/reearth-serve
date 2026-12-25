/**
 * Asset and version rows as the API shows them.
 *
 * The rows carry ledger fields that are not part of the API (`blobKey`
 * and `storeEtag`, ADR-017 §3 and §4). Every route that sends an asset or a version passes it through
 * here, so where the bytes live stays an implementation detail. For the same
 * reason `container.index` names the format of the index and not its key: the
 * key of a shared blob would show which rows have the same bytes. The stored
 * `contentType` is normalized on the way out, as every response header is.
 */
import type { AssetMetadata as ApiAssetMetadata, AssetVersion as ApiAssetVersion } from "../../shared/api";
import { storedMediaType } from "../file/media-type";
import type { AssetMetadata, AssetVersion, ContainerMeta } from "./model";

const INDEX_FORMAT = "container.v1";

function containerResponse(container: ContainerMeta | undefined): { container?: ContainerMeta } {
  if (!container) return {};
  return { container: "index" in container ? { ...container, index: INDEX_FORMAT } : container };
}

export function toVersionResponse(version: AssetVersion): ApiAssetVersion {
  const { blobKey: _blobKey, ...rest } = version;
  return { ...rest, contentType: storedMediaType(version.contentType), ...containerResponse(version.container) };
}

export function toAssetResponse(asset: AssetMetadata): ApiAssetMetadata {
  const { blobKey: _blobKey, storeEtag: _storeEtag, currentVersion, ...rest } = asset;
  return {
    ...rest,
    contentType: storedMediaType(asset.contentType),
    ...containerResponse(asset.container),
    ...(currentVersion && { currentVersion: toVersionResponse(currentVersion) }),
  };
}

/** An upload result (`{ asset, url, siteUrl? }`) with its asset projected. */
export function toUploadResponse<T extends { asset: AssetMetadata }>(result: T): Omit<T, "asset"> & { asset: ApiAssetMetadata } {
  return { ...result, asset: toAssetResponse(result.asset) };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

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
  });

  test("responses drop blobKey from the asset and its current version", () => {
    const version: AssetVersion = {
      id: "v1", assetId: "a1", version: 2, filename: "f", contentType: "t", size: 1, createdAt: 1, blobKey: "blobs/w1/x",
    };
    const asset: AssetMetadata = {
      id: "a1", filename: "f", contentType: "t", size: 1, createdAt: 1, expiresAt: 0, blobKey: "blobs/w1/y",
      currentVersion: version,
    };
    const shown = toAssetResponse(asset);
    expect(shown).not.toHaveProperty("blobKey");
    expect(shown.currentVersion).not.toHaveProperty("blobKey");
    expect(shown.currentVersion?.id).toBe("v1");
    expect(toVersionResponse(version)).not.toHaveProperty("blobKey");
    expect(toUploadResponse({ asset, url: "u" })).toEqual({ asset: shown, url: "u" });
  });
}
