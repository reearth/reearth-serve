import type { ArchiveFormat, AssetMetadata, AssetVersion } from "../model";
import type { Job } from "../../job/model";
import { failureClassOf } from "../../job/failure-class";
import type { JobQueue } from "../../queue/port";
import type { ExtractionMessage } from "../../extraction/handler";
import { enqueueThumbnail, type ThumbnailMessage } from "../../thumbnail/queue";
import { originalKey } from "../../blob/model";
import { siteUrlFor } from "../../site/url";
import type { ArchiveFinalisation } from "./finalise-archive";
import { generateId } from "./shared";

export interface UploadVersionResult {
  version: AssetVersion;
  url: string;
  /** Site host of the asset when it is an archive (ADR-013 B1). */
  siteUrl?: string;
  generation?: number;
}

/** What an upload knows about its bytes once they are stored, however they got there. */
export type StoredVersion = Pick<
  AssetVersion,
  "id" | "filename" | "contentType" | "size" | "sha256" | "integrity" | "contentEncoding" | "originalSize" | "userMeta" | "blobKey"
>;

/** The rows of a new version: `version` is 0 until the store assigns the number inside the insert. */
export function versionRows(
  asset: AssetMetadata, stored: StoredVersion, archiveFormat: ArchiveFormat | null, finalised: ArchiveFinalisation, skipExtraction: boolean, now: number,
): { version: AssetVersion; job?: Job } {
  const version: AssetVersion = {
    ...stored,
    assetId: asset.id,
    version: 0,
    createdAt: now,
    ...(archiveFormat && { type: "archive" as const, archiveFormat, ...(!skipExtraction && { status: "pending" as const }) }),
    ...finalised,
  };
  if (!archiveFormat || skipExtraction) return { version };

  const job: Job = {
    id: generateId(),
    assetId: asset.id,
    versionId: version.id,
    type: "archive-extraction",
    status: "pending",
    failureClass: failureClassOf("archive-extraction", archiveFormat),
    createdAt: now,
    updatedAt: now,
    ...(asset.sessionId && { sessionId: asset.sessionId }),
    ...(asset.projectId && { projectId: asset.projectId }),
  };
  return { version: { ...version, jobId: job.id }, job };
}

/** Queue a committed version's extraction and thumbnails. The cron re-sends an extraction whose send failed here. */
export async function enqueueVersionWork(
  version: AssetVersion,
  job: Job | undefined,
  queues: { extractionQueue?: JobQueue<ExtractionMessage> | null; thumbnailQueue?: JobQueue<ThumbnailMessage> | null },
): Promise<void> {
  const sourceKey = originalKey(version);
  if (job && version.archiveFormat && queues.extractionQueue) {
    try {
      await queues.extractionQueue.send({
        jobId: job.id,
        assetId: version.assetId,
        versionId: version.id,
        archiveKey: sourceKey,
        archiveFilename: version.filename,
        archiveFormat: version.archiveFormat,
      });
    } catch (e) {
      console.error("Failed to enqueue extraction:", e);
    }
  }
  await enqueueThumbnail(queues.thumbnailQueue ?? null, {
    assetId: version.assetId,
    versionId: version.id,
    sourceKey,
    contentType: version.contentType,
    size: version.size,
  });
}

/** The site host follows the asset: a new version is a redeploy behind the same hostname (ADR-013 B1). */
export function versionUploadResult(version: AssetVersion, baseUrl: string, siteHostSuffix?: string): UploadVersionResult {
  const siteUrl = siteUrlFor({ assetId: version.assetId, baseUrl, siteHostSuffix, archive: version.type === "archive" });
  return {
    version,
    url: `${baseUrl}/files/${version.assetId}/${encodeURIComponent(version.filename)}`,
    ...(siteUrl && { siteUrl }),
  };
}
