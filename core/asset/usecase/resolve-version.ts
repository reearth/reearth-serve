import type { AssetMetadata, AssetVersion } from "../model";
import type { MetadataStore, VersionStore } from "../repository";
import { isOriginal } from "./shared";

export interface ResolvedAsset {
  asset: AssetMetadata;
  version: AssetVersion | null;
}

export async function activeVersion(versions: VersionStore, asset: AssetMetadata): Promise<AssetVersion | null> {
  const active = asset.activeVersionId ? await versions.find(asset.activeVersionId) : null;
  return active ?? (await versions.findLatest(asset.id));
}

/** Versions uploaded since then are extracted under their own prefix (ADR-005, amendment 2026-11-05). */
export const OWN_PREFIX_SINCE = Date.UTC(2026, 10, 8);

/** No presigned upload URL lives longer. */
const LONGEST_UPLOAD_URL_MS = 24 * 60 * 60 * 1000;

/**
 * Whether what the version's URL answers may be cached for good. Not where its
 * files may still move or its bytes may be rejected, and not while the URL
 * that uploaded an original can still replace its object: unlike a later
 * version's, it may have been signed without a hash, by an older release.
 */
export function isSettled(
  version: Pick<AssetVersion, "version" | "type" | "status" | "createdAt" | "integrity" | "sha256">, now = Date.now(),
): boolean {
  return !mayShareAssetPrefix(version) && !mayBeRejected(version) && !(isOriginal(version) && now < version.createdAt + LONGEST_UPLOAD_URL_MS);
}

/** Its declared hash is still being checked, and a mismatch deletes it. */
export function mayBeRejected(version: Pick<AssetVersion, "integrity" | "sha256">): boolean {
  return version.integrity === "pending" && version.sha256 !== undefined;
}

/**
 * True for an archive version whose files may still lie under the asset's
 * prefix, mixed with the first upload's. Extracting it again ends that. For
 * any other version a missing file is a missing file, whatever its status.
 */
export function mayShareAssetPrefix(version: Pick<AssetVersion, "version" | "type" | "status" | "createdAt">): boolean {
  return !isOriginal(version) && version.type === "archive" && version.createdAt < OWN_PREFIX_SINCE
    && version.status !== undefined && version.status !== "ready";
}

/**
 * Resolve an ID (asset or version) to an asset + its active/latest version.
 * Returns null if not found.
 */
export async function resolveAssetVersion(
  metadata: MetadataStore,
  versions: VersionStore,
  id: string,
): Promise<ResolvedAsset | null> {
  // 1. Try as asset ID
  const asset = await metadata.find(id);
  if (asset) return { asset, version: await activeVersion(versions, asset) };

  // 2. Try as version ID
  const version = await versions.find(id);
  if (version) {
    const parentAsset = await metadata.find(version.assetId);
    if (parentAsset) {
      return { asset: parentAsset, version };
    }
  }

  return null;
}

/**
 * Get asset metadata enriched with currentVersion and versionCount.
 */
export async function enrichAssetWithVersion(
  metadata: MetadataStore,
  versions: VersionStore,
  id: string,
): Promise<AssetMetadata | null> {
  const asset = await metadata.find(id);
  if (!asset) return null;

  const versionCount = await versions.count(id);

  if (versionCount === 0) return { ...asset, versionCount: 0 };

  const currentVersion = await activeVersion(versions, asset);
  return {
    ...asset,
    ...(currentVersion && { currentVersion }),
    versionCount,
  };
}
