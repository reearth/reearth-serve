// Re-export shared API types
export type {
  AssetAccess,
  AssetType,
  AssetStatus,
  ArchiveFormat,
  AssetMetadata,
  AssetVersion,
  ContainerMeta,
  AssetUploadResult,
  PresignedUploadResult,
  MultipartUploadResult,
  UploadPart,
} from "../../shared/api";

// Re-export archive format detection (shared enum values)
import type { ArchiveFormat, AssetMetadata, AssetVersion } from "../../shared/api";

const archiveExtensions: Record<string, ArchiveFormat> = {
  ".zip": "zip",
  ".tar": "tar",
  ".tar.gz": "tar.gz",
  ".tgz": "tar.gz",
  ".tar.bz2": "tar.bz2",
};

export function detectArchiveFormat(filename: string): ArchiveFormat | null {
  const lower = filename.toLowerCase();
  for (const [ext, format] of Object.entries(archiveExtensions)) {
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
}
