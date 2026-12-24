import type { AssetVersion } from "../model";
import { detectArchiveFormat } from "../model";
import { AssetGone, type AtomicWrites, type FileStorage, type MetadataStore, type Publishing } from "../repository";
import type { Job } from "../../job/model";
import { dropUnwrittenBytes, generateId, versionRoot, versionStorageKey, type Written } from "./shared";
import { finaliseArchive, writtenKeys } from "./finalise-archive";
import type { ArchiveCache } from "../../archive";
import { siteUrlFor } from "../../site/url";
import { enqueueThumbnail } from "../../thumbnail/queue";
import type { ThumbnailMessage } from "../../thumbnail/queue";
import type { JobQueue } from "../../queue/port";
import type { ExtractionMessage } from "../../extraction/handler";
import { failureClassOf } from "../../job/failure-class";
import { storedMediaType } from "../../file/media-type";
import { bodyMatchingLabel } from "../compression";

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
  },
  baseUrl: string,
  options?: { extractionQueue?: JobQueue<ExtractionMessage> | null; thumbnailQueue?: JobQueue<ThumbnailMessage> | null; skipExtraction?: boolean; usageScopes?: string[]; siteHostSuffix?: string; versionId?: string; userMeta?: Record<string, unknown>; publish?: Publishing<AssetVersion>; written?: Written; archives?: ArchiveCache },
): Promise<UploadVersionResult | null> {
  const asset = await metadata.find(assetId);
  if (!asset) return null;

  const versionId = options?.versionId ?? generateId();
  const now = Date.now();
  const contentType = storedMediaType(file.type);
  const key = versionStorageKey(assetId, versionId, file.name);

  const body = await bodyMatchingLabel(file.body, file.contentEncoding);
  await storage.put(key, body, contentType, file.size,
    file.contentEncoding ? { contentEncoding: file.contentEncoding } : undefined,
  );

  const archiveFormat = detectArchiveFormat(file.name);
  const finalised = await finaliseArchive(
    { storage, archives: options?.archives },
    { root: versionRoot(assetId, versionId), filename: file.name, size: file.size, archiveFormat },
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
    size: file.size,
    createdAt: now,
    ...(file.contentEncoding && { contentEncoding: file.contentEncoding }),
    ...(file.contentEncoding && file.originalSize && { originalSize: file.originalSize }),
    ...(archiveFormat && {
      type: "archive" as const,
      ...(!options?.skipExtraction && { status: "pending" as const }),
      archiveFormat,
    }),
    ...(options?.userMeta && { userMeta: options.userMeta }),
    ...finalised,
  };

  // Create extraction job for archives
  let job: Job | undefined;
  if (archiveFormat && !options?.skipExtraction) {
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
    ({ generation, ...savedVersion } = await writes.createVersion({
      version: versionInput,
      job,
      usageScopes: options?.usageScopes,
      publish: options?.publish?.of(versionInput),
    }));

    // Enqueue only after the rows are committed: the consumer reads them.
    if (job && archiveFormat && options?.extractionQueue) {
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

    await enqueueThumbnail(options?.thumbnailQueue ?? null, {
      assetId,
      versionId,
      sourceKey: key,
      contentType,
      size: file.size,
    });
  } catch (e) {
    await dropUnwrittenBytes(storage, [key, ...writtenKeys(finalised)], e, options?.publish ?? options?.written);
    if (e instanceof AssetGone) return null;
    throw e;
  }

  // The site host follows the asset, not the new version: uploading a version
  // is a redeploy behind the same hostname (ADR-013 B1).
  const siteUrl = siteUrlFor({
    assetId,
    baseUrl,
    siteHostSuffix: options?.siteHostSuffix,
    archive: Boolean(archiveFormat),
  });

  return {
    version: savedVersion,
    url: `${baseUrl}/files/${assetId}/${encodeURIComponent(file.name)}`,
    ...(siteUrl && { siteUrl }),
    ...(generation !== null && { generation }),
  };
}
