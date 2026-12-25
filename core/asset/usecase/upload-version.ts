import type { AssetVersion } from "../model";
import { detectArchiveFormat } from "../model";
import { NO_ARCHIVE_SETTINGS, type ArchiveSettings } from "../archive-settings";
import { AssetGone, type AtomicWrites, type FileStorage, type MetadataStore } from "../repository";
import { dropUnwrittenBytes, generateId, versionRoot, versionStorageKey, type RowCheck } from "./shared";
import { finaliseArchive, writtenKeys } from "./finalise-archive";
import type { ArchiveCache } from "../../archive";
import { UploadUnderVerificationError } from "../integrity";
import { abandonUpload } from "../../blob/usecase";
import { storeDirectUpload } from "../../blob/direct-upload";
import type { ThumbnailMessage } from "../../thumbnail/queue";
import type { JobQueue } from "../../queue/port";
import type { ExtractionMessage } from "../../extraction/handler";
import { storedMediaType } from "../../file/media-type";
import { enqueueVersionWork, versionRows, versionUploadResult, type UploadVersionResult } from "./version-row";

export type { UploadVersionResult };

export async function uploadVersion(
  metadata: MetadataStore,
  writes: Pick<AtomicWrites, "createVersion">,
  storage: FileStorage,
  assetId: string,
  file: {
    name: string;
    type?: string;
    body: ReadableStream<Uint8Array>;
    size: number;
    contentEncoding?: string;
    originalSize?: number;
    /**
     * Declared SHA-256 of the body, lowercase hex (ADR-017 §1). The store
     * verifies it and writes nothing on a mismatch (`ChecksumMismatchError`).
     * With `size` 0 it must be the SHA-256 of zero bytes; anything else is a
     * mismatch, whatever the scope holds (§4; see `storeDirectUpload`).
     */
    sha256?: string;
  },
  baseUrl: string,
  options: {
    extractionQueue?: JobQueue<ExtractionMessage> | null; thumbnailQueue?: JobQueue<ThumbnailMessage> | null;
    skipExtraction?: boolean; usageScopes?: string[]; siteHostSuffix?: string; versionId?: string;
    userMeta?: Record<string, unknown>; archives?: ArchiveCache; archiveSettings?: ArchiveSettings; replaces?: string | null;
  } & RowCheck<AssetVersion>,
): Promise<UploadVersionResult | null> {
  const asset = await metadata.find(assetId);
  if (!asset) return null;
  // Undeclared pending uploads cannot fail verification, so only a declared
  // hash holds versions back.
  if (asset.integrity === "pending" && asset.sha256) throw new UploadUnderVerificationError(assetId);

  const versionId = options.versionId ?? generateId();
  const now = Date.now();
  const contentType = storedMediaType(file.type);
  // As for a first upload (`uploadAsset`): a blob, or the classic key.
  // A declared mismatch throws here, before any row exists, with nothing stored.
  const stored = await storeDirectUpload(storage, options.blob, {
    body: file.body, size: file.size, contentType, contentEncoding: file.contentEncoding, sha256: file.sha256,
  }, { key: versionStorageKey(assetId, versionId, file.name), rowId: versionId }, now);
  const key = stored.key;

  const archiveFormat = detectArchiveFormat(file.name, options?.archiveSettings ?? NO_ARCHIVE_SETTINGS);
  const finalised = await finaliseArchive(
    { storage, archives: options.archives },
    { root: versionRoot(assetId, versionId), key, filename: file.name, size: stored.size, archiveFormat },
  );

  const { version, job } = versionRows(asset, {
    id: versionId,
    filename: file.name,
    contentType,
    size: stored.size,
    sha256: stored.sha256,
    integrity: "verified",
    ...(file.contentEncoding && { contentEncoding: file.contentEncoding }),
    ...(file.contentEncoding && file.originalSize && { originalSize: file.originalSize }),
    ...(options.userMeta && { userMeta: options.userMeta }),
    ...(stored.placement && stored.placement.kind !== "classic" && { blobKey: key }),
  }, archiveFormat, finalised, options.skipExtraction ?? false, now);

  let savedVersion: AssetVersion;
  let generation: number | null;
  try {
    // Job row, version row and storage-usage counters in one atomic write
    // (ADR-012 §3). The version number is assigned inside that batch.
    // The claim on the bytes is checked in the same write (ADR-017 §5).
    ({ generation, ...savedVersion } = await writes.createVersion({
      version,
      job,
      usageScopes: options.usageScopes,
      publish: options.publish?.of(version),
      original: stored.placement,
      replaces: options.replaces,
    }));

    // Only after the rows are committed: the consumers read them.
    await enqueueVersionWork(savedVersion, job, options);
  } catch (e) {
    if (options.blob) {
      const failure = await abandonUpload(options.blob.refs, stored.placement!, writtenKeys(finalised), versionId, e);
      if (e instanceof AssetGone) return null; // deleted while the body was arriving
      throw failure;
    }
    await dropUnwrittenBytes(storage, [key, ...writtenKeys(finalised)], e, options.publish ?? options.written);
    if (e instanceof AssetGone) return null;
    throw e;
  }

  return { ...versionUploadResult(savedVersion, baseUrl, options.siteHostSuffix), ...(generation !== null && { generation }) };
}
