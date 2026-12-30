// Re-export shared API types
export type {
  AssetAccess,
  AssetType,
  AssetStatus,
  ArchiveFormat,
  ContainerMeta,
  Integrity,
  AssetUploadResult,
  PresignedUploadResult,
  MultipartUploadResult,
  UploadPart,
} from "../../shared/api";

// Re-export archive format detection (shared enum values)
import type {
  ArchiveFormat,
  AssetMetadata as ApiAssetMetadata,
  AssetVersion as ApiAssetVersion,
} from "../../shared/api";

import type { ArchiveSettings } from "./archive-settings";

/**
 * Ledger fields of an asset or version row that are not part of the API.
 *
 * `blobKey` is where the row's original bytes live when they are in the blob
 * layer (ADR-017 §3); absent means the classic per-asset key. Read it only
 * through `originalKey` (core/blob/model.ts). Responses drop it
 * (`toAssetResponse`, core/asset/response.ts): a storage key is not something
 * a client should come to depend on.
 */
interface StorageFields {
  blobKey?: string;
  /**
   * The entity tag the store gave a presigned upload (quoted, as `head`
   * returns it). Responses keep it when the row is moved to a blob, whose own
   * tag would tell the uploader that the bytes were already there (ADR-017 §4).
   */
  storeEtag?: string;
}

interface AssetLedgerFields extends StorageFields {
  /**
   * The original upload, version 0, was deleted while later versions stay.
   * The row's file fields then describe bytes that no longer exist.
   */
  originalDeleted?: boolean;
  /** The anonymous session that owns the asset. Its ID is a credential, so responses drop it. */
  sessionId?: string;
}

export type AssetVersion = ApiAssetVersion & StorageFields;
export type AssetMetadata = Omit<ApiAssetMetadata, "currentVersion" | "expiresAt"> & AssetLedgerFields & {
  expiresAt: number;
  currentVersion?: AssetVersion;
};

const archiveExtensions: Record<string, ArchiveFormat> = {
  ".zip": "zip",
  ".tar": "tar",
  ".tar.gz": "tar.gz",
  ".tgz": "tar.gz",
  ".tar.bz2": "tar.bz2",
};

/** Accepted only with `ArchiveSettings.moreFormats`; a single file otherwise, as before. */
const moreArchiveExtensions: Record<string, ArchiveFormat> = {
  ".tar.xz": "tar.xz",
  ".txz": "tar.xz",
  ".tar.zst": "tar.zst",
  ".tzst": "tar.zst",
  ".7z": "7z",
};

export function detectArchiveFormat(filename: string, settings: Pick<ArchiveSettings, "moreFormats">): ArchiveFormat | null {
  const lower = filename.toLowerCase();
  const accepted = { ...archiveExtensions, ...(settings.moreFormats && moreArchiveExtensions) };
  for (const [ext, format] of Object.entries(accepted)) {
    if (lower.endsWith(ext)) return format;
  }
  return null;
}

export function extractionCompleted(row: Pick<AssetMetadata | AssetVersion, "status" | "fileCount">): boolean {
  return row.status === "ready" && row.fileCount !== undefined;
}

// Worker-only types (not in shared — use runtime-specific APIs)

export interface StoredFile {
  body: ReadableStream;
  size: number;
  contentType: string;
  contentEncoding?: string;
  /** Size of the content once decoded, for an encoded object that was stored with it. */
  originalSize?: number;
  /** Entity tag of the stored object in HTTP form (quoted), when the store provides one. */
  etag?: string;
  range?: { offset: number; length: number; totalSize: number };
}

export interface UploadSession {
  id: string;
  /** Set on an upload of a new version: the asset it goes to. `id` is then the version's ID, otherwise the new asset's. */
  assetId?: string;
  filename: string;
  contentType: string;
  size: number;
  createdAt: number;
  expiresAt: number;
  s3UploadId?: string;
  partCount?: number;
  contentEncoding?: string;
  sessionId?: string;
  projectId?: string;
  skipExtraction?: boolean;
  /** Declared SHA-256 of the stored bytes, lowercase hex (ADR-017 §1). */
  sha256?: string;
  /**
   * The blob scope of a declared upload (`blobScope`, ADR-017 §3): where
   * completion looks for an identical blob to adopt once the hash is
   * confirmed. The session itself always uploads to its classic
   * `assets/{id}/{filename}` (ADR-017 §4).
   */
  blobScope?: string;
  /**
   * The session's key is reserved in the ledger (ADR-017 §5), and completion
   * uses the reservation up. Absent on a session created before reservations
   * existed.
   */
  reserved?: true;
  /** Why a completion refused the file. Every later one is refused too. */
  refused?: "size" | "hash" | "gzip";
}
