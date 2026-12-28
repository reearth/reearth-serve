import type { AssetMetadata, AssetVersion } from "../model";
import type { VersionStore } from "../repository";
import { isOriginal } from "./shared";

/** Versions uploaded since then are extracted under their own prefix (ADR-005, amendment 2026-11-05). */
export const OWN_PREFIX_SINCE = Date.UTC(2026, 10, 8);

/** No presigned upload URL lives longer. */
export const uploadDeadline = (createdAt: number) => createdAt + 24 * 60 * 60 * 1000;

/**
 * Whether what the version's URL answers may be cached for good. Not where its
 * files may still move or its bytes may be rejected, and not while the URL
 * that uploaded an original can still replace its object: unlike a later
 * version's, it may have been signed without a hash, by an older release.
 */
export function isSettled(
  version: Pick<AssetVersion, "version" | "type" | "status" | "createdAt" | "integrity" | "sha256">, now = Date.now(),
): boolean {
  return !mayShareAssetPrefix(version) && !mayBeRejected(version) && !(isOriginal(version) && now < uploadDeadline(version.createdAt));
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

/** An asset as the API shows it: with its current version and how many it has. */
export async function enrichAssetWithVersion(versions: VersionStore, id: string): Promise<AssetMetadata | null> {
  const found = await versions.findCurrent(id);
  return found && { ...found.asset, ...(found.version && { currentVersion: found.version }), versionCount: found.count };
}
