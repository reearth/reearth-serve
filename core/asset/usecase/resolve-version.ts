import type { AssetMetadata, AssetVersion } from "../model";
import type { VersionStore } from "../repository";

/** Versions uploaded since then are extracted under their own prefix (ADR-005, amendment 2026-11-05). */
const OWN_PREFIX_SINCE = Date.UTC(2026, 10, 8);

/**
 * True for an archive version whose files may still lie under the asset's
 * prefix, mixed with the first upload's. Extracting it again ends that. For
 * any other version a missing file is a missing file, whatever its status.
 */
export function mayShareAssetPrefix(version: Pick<AssetVersion, "type" | "status" | "createdAt">): boolean {
  return version.type === "archive" && version.createdAt < OWN_PREFIX_SINCE
    && version.status !== undefined && version.status !== "ready";
}

/** An asset as the API shows it: with its current version and how many it has. */
export async function enrichAssetWithVersion(versions: VersionStore, id: string): Promise<AssetMetadata | null> {
  const found = await versions.findCurrent(id);
  return found && { ...found.asset, ...(found.version && { currentVersion: found.version }), versionCount: found.count };
}
