import type { ArchiveSource } from "../archive";
import { originalKey } from "../blob/model";
import { extractionCompleted, type AssetMetadata, type AssetVersion, type ContainerMeta, type Integrity } from "./model";
import { mayShareAssetPrefix } from "./usecase/resolve-version";

/**
 * One storage layout an asset's bytes may live under. Versioned assets use
 * `assets/{asset}/v/{version}/…`; assets that predate ADR-005 use
 * `assets/{asset}/…`. They differ only in prefix and in which row describes
 * the uploaded object, so delivery and listing work against this shape and
 * never against the raw asset and version rows. The original itself may be a
 * blob outside either prefix (ADR-017 §3); `originalKey` names it.
 */
export interface Layout {
  root: string;
  originalKey: string;
  filename: string;
  size: number;
  contentType: string;
  contentEncoding?: string;
  originalSize?: number;
  archive: boolean;
  archiveFormat?: string;
  container?: ContainerMeta;
  /** Ledger SHA-256 of the original's stored bytes, when recorded. */
  sha256?: string;
  integrity?: Integrity;
  /** The original's entity tag where it is not the stored object's own (`storeEtag`). */
  etag?: string;
  /** The tag the original had when its upload completed, where an upload URL may still replace it. */
  completedEtag?: string;
}

/** The version's own layout first. The asset's follows only where a version's files may still lie there. */
export function assetLayouts(asset: AssetMetadata, version: AssetVersion | null): Layout[] {
  const legacy = layoutOf(`assets/${asset.id}`, asset);
  if (!version) return [legacy];
  const own = layoutOf(`assets/${asset.id}/v/${version.id}`, version);
  return mayShareAssetPrefix(version) ? [own, legacy] : [own];
}

export interface ServedLayouts {
  layouts: Layout[];
  /** The original to read entries from until extraction finishes, or null. */
  inPlace: ArchiveSource | null;
}

/** A zip read in place holds every file of its version, so nothing stored for another upload may answer for it. */
export function servedLayouts(asset: AssetMetadata, version: AssetVersion | null): ServedLayouts {
  const layouts = assetLayouts(asset, version);
  const inPlace = layouts[0].archive && !extractionCompleted(version ?? asset) ? archiveSource(layouts[0]) : null;
  return { layouts: inPlace ? [layouts[0]] : layouts, inPlace };
}

function layoutOf(root: string, row: AssetMetadata | AssetVersion): Layout {
  return {
    root,
    originalKey: originalKey(row),
    filename: row.filename,
    size: row.size,
    contentType: row.contentType,
    contentEncoding: row.contentEncoding,
    originalSize: row.originalSize,
    archive: row.type === "archive",
    archiveFormat: row.archiveFormat,
    container: row.container,
    sha256: row.sha256,
    integrity: row.integrity,
    // Until the row is moved to a blob, the object's own tag is the right one.
    ...("storeEtag" in row && (row.blobKey ? { etag: row.storeEtag } : { completedEtag: row.storeEtag })),
  };
}

export function entryKey(layout: Layout, path: string): string {
  return `${layout.root}/files/${path}`;
}

export function manifestKey(layout: Layout): string {
  return `${layout.root}/_archive/_manifest.jsonl`;
}

export function archiveSource(layout: Layout): ArchiveSource | null {
  if (layout.archiveFormat !== "zip") return null;
  const index = layout.container && "index" in layout.container ? layout.container.index : undefined;
  return { key: layout.originalKey, size: layout.size, filename: layout.filename, ...(index && { index }), ...(layout.etag && { etag: layout.etag }) };
}
