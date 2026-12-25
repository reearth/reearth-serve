import type { AssetMetadata, AssetVersion } from "../asset/model";
import type { MetadataStore, VersionStore } from "../asset/repository";
import { assetPrefix, versionPrefix } from "../asset/usecase/shared";
import type { CleanupPendingStore } from "../cleanup/repository";
import type { Job } from "../job/model";

type Extraction = Pick<Job, "assetId" | "versionId">;

/**
 * What an extraction wrote (container/archive-extractor keyRoot) that belongs
 * to nothing any more. A job and its row are created in one write and IDs are
 * never used again, so a job without its row can only belong to a deleted one.
 */
function leftoversOf(job: Extraction, asset: AssetMetadata | null, version: AssetVersion | null): string[] {
  if (job.versionId) return version ? [] : [versionPrefix(job.assetId, job.versionId)];
  const prefix = assetPrefix(job.assetId);
  if (!asset) return [prefix];
  // Version 0 is gone and the asset is not. Its prefix also holds the later versions (ADR-005).
  return asset.originalDeleted ? [`${prefix}files/`, `${prefix}_archive/`, `${prefix}_thumbs/`] : [];
}

export async function queueLeftovers(
  { metadata, versions, pendingCleanup }: { metadata: MetadataStore; versions: VersionStore; pendingCleanup: CleanupPendingStore },
  job: Extraction,
): Promise<void> {
  const asset = job.versionId ? null : await metadata.find(job.assetId);
  const version = job.versionId ? await versions.find(job.versionId) : null;
  for (const prefix of leftoversOf(job, asset, version)) await pendingCleanup.add(prefix);
}
