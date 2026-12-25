import type { AssetVersion } from "../model";
import { detectArchiveFormat } from "../model";
import { NO_ARCHIVE_SETTINGS, type ArchiveSettings } from "../archive-settings";
import { AssetGone, type AtomicWrites, type FileStorage, type MetadataStore } from "../repository";
import type { Job } from "../../job/model";
import { dropUnwrittenBytes, generateId, versionRoot, versionStorageKey, type RowCheck } from "./shared";
import { finaliseArchive, writtenKeys } from "./finalise-archive";
import type { ArchiveCache } from "../../archive";
import { UploadUnderVerificationError } from "../integrity";
import { abandonUpload } from "../../blob/usecase";
import { storeDirectUpload } from "../../blob/direct-upload";
import { siteUrlFor } from "../../site/url";
import { enqueueThumbnail } from "../../thumbnail/queue";
import type { ThumbnailMessage } from "../../thumbnail/queue";
import type { JobQueue } from "../../queue/port";
import type { ExtractionMessage } from "../../extraction/handler";
import { failureClassOf } from "../../job/failure-class";
import { storedMediaType } from "../../file/media-type";

export interface UploadVersionResult {
  version: AssetVersion;
  url: string;
  /** Site host of the asset when it is an archive (ADR-013 B1). */
  siteUrl?: string;
  generation?: number;
}

export async function uploadVersion(
  metadata: MetadataStore,
  writes: AtomicWrites,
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
    userMeta?: Record<string, unknown>; archives?: ArchiveCache; archiveSettings?: ArchiveSettings; replaces?: string;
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

  // `version` is assigned by the store inside the INSERT (race-free).
  // We seed 0 here so the field exists on the model; the stored record
  // receives its real version number when save() returns.
  const versionInput: AssetVersion = {
    id: versionId,
    assetId,
    version: 0,
    filename: file.name,
    contentType,
    size: stored.size,
    createdAt: now,
    sha256: stored.sha256,
    integrity: "verified",
    ...(file.contentEncoding && { contentEncoding: file.contentEncoding }),
    ...(file.contentEncoding && file.originalSize && { originalSize: file.originalSize }),
    ...(archiveFormat && {
      type: "archive" as const,
      ...(!options.skipExtraction && { status: "pending" as const }),
      archiveFormat,
    }),
    ...(options.userMeta && { userMeta: options.userMeta }),
    ...finalised,
    ...(stored.placement && stored.placement.kind !== "classic" && { blobKey: key }),
  };

  // Create extraction job for archives
  let job: Job | undefined;
  if (archiveFormat && !options.skipExtraction) {
    const jobId = generateId();
    job = {
      id: jobId,
      assetId,
      type: "archive-extraction",
      status: "pending",
      failureClass: failureClassOf("archive-extraction", archiveFormat),
      createdAt: now,
      updatedAt: now,
      versionId,
      ...(asset.sessionId && { sessionId: asset.sessionId }),
      ...(asset.projectId && { projectId: asset.projectId }),
    };
    versionInput.jobId = jobId;
  }

  let savedVersion: AssetVersion;
  let generation: number | null;
  try {
    // Job row, version row and storage-usage counters in one atomic write
    // (ADR-012 §3). The version number is assigned inside that batch.
    // The claim on the bytes is checked in the same write (ADR-017 §5).
    ({ generation, ...savedVersion } = await writes.createVersion({
      version: versionInput,
      job,
      usageScopes: options.usageScopes,
      publish: options.publish?.of(versionInput),
      original: stored.placement,
      replaces: options.replaces,
    }));

    // Enqueue only after the rows are committed: the consumer reads them.
    if (job && archiveFormat && options.extractionQueue) {
      try {
        await options.extractionQueue.send({
          jobId: job.id,
          assetId,
          versionId,
          archiveKey: key,
          archiveFilename: file.name,
          archiveFormat,
        });
      } catch (e) {
        console.error("Failed to enqueue extraction:", e);
      }
    }

    await enqueueThumbnail(options.thumbnailQueue ?? null, {
      assetId,
      versionId,
      sourceKey: key,
      contentType,
      size: stored.size,
    });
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

  // The site host follows the asset, not the new version: uploading a version
  // is a redeploy behind the same hostname (ADR-013 B1).
  const siteUrl = siteUrlFor({
    assetId,
    baseUrl,
    siteHostSuffix: options.siteHostSuffix,
    archive: Boolean(archiveFormat),
  });

  return {
    version: savedVersion,
    url: `${baseUrl}/files/${assetId}/${encodeURIComponent(file.name)}`,
    ...(siteUrl && { siteUrl }),
    ...(generation !== null && { generation }),
  };
}
