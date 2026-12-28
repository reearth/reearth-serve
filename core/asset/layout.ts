import type { ArchiveSource } from "../archive";
import { servedOnArrival, type ArchiveSettings } from "./archive-settings";
import { originalKey } from "../blob/model";
import { extractionCompleted, type ArchiveFormat, type AssetMetadata, type AssetVersion, type ContainerMeta, type Integrity } from "./model";
import { LONGEST_UPLOAD_URL_MS, mayShareAssetPrefix } from "./usecase/resolve-version";
import { assetRoot, isOriginal, versionRoot } from "./usecase/shared";

/**
 * One storage layout an asset's bytes may live under. Versions from 1
 * use `assets/{asset}/v/{version}/…`; the original upload, version 0, uses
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
  archiveFormat?: ArchiveFormat;
  container?: ContainerMeta;
  /** Ledger SHA-256 of the original's stored bytes, when recorded. */
  sha256?: string;
  integrity?: Integrity;
  /** The original's entity tag where it is not the stored object's own (`storeEtag`). */
  etag?: string;
  /** The tag the original had when its upload completed, where an upload URL may still replace it. */
  completedEtag?: string;
  replaceableUntil?: number;
}

export function originalReplaced(layout: Layout, etag: string | undefined): boolean {
  return layout.completedEtag !== undefined && etag !== layout.completedEtag;
}

/** An old archive version can also read entries under the asset's prefix if the first upload was an archive. */
export function assetLayouts(asset: AssetMetadata, version: AssetVersion | null): Layout[] {
  const legacy = layoutOf(assetRoot(asset.id), asset);
  if (!version || isOriginal(version)) return [legacy];
  const own = layoutOf(versionRoot(asset.id, version.id), version);
  return legacy.archive && mayShareAssetPrefix(version) ? [own, legacy] : [own];
}

export interface ServedLayouts {
  layouts: Layout[];
  /** The original to read entries from until extraction finishes, or null. */
  inPlace: ArchiveSource | null;
  /** The original to look in for an entry the finished extraction left out, or null. */
  missed: ArchiveSource | null;
}

/** An archive read in place holds every file of its version, so nothing stored for another upload may answer for it. */
export function servedLayouts(asset: AssetMetadata, version: AssetVersion | null, settings: ArchiveSettings): ServedLayouts {
  const layouts = assetLayouts(asset, version);
  const [own] = layouts;
  if (!own.archive) return { layouts, inPlace: null, missed: null };
  if (extractionCompleted(version ?? asset)) {
    return { layouts, inPlace: null, missed: settings.missedFromOriginal ? archiveSource(own) : null };
  }
  const inPlace = servedOnArrival(own.archiveFormat, settings) ? archiveSource(own) : null;
  return { layouts: inPlace ? [own] : layouts, inPlace, missed: null };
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
    ...(!("version" in row) && !row.blobKey && (row.storeEtag || row.integrity !== "verified") &&
      { replaceableUntil: row.createdAt + LONGEST_UPLOAD_URL_MS }),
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
  if (!layout.archiveFormat) return null;
  const { container, archiveFormat: format } = layout;
  return {
    key: layout.originalKey,
    size: layout.size,
    replaceableUntil: layout.replaceableUntil,
    filename: layout.filename,
    ...(format !== "zip" && { format }),
    ...(container && "index" in container && { index: container.index }),
    ...(container && "format" in container && container.pack && { pack: container.pack }),
    ...(layout.etag && { etag: layout.etag }),
  };
}
