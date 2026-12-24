import type { MetadataStore, VersionStore } from "../../core/asset/repository";
import { grantCoversJob, type RunGrant } from "../../core/container/grant";
import type { Job } from "../../core/job/model";
import type { JobStore } from "../../core/job/repository";

/**
 * How long a finished job may still use its grant. The extractor removes its
 * checkpoint and writes its log after it reported.
 */
const FINISHED_GRACE_MS = 2 * 60 * 1000;
/** How long an answer is reused, so a job that ended can go on for this much longer. */
const CACHE_MS = 10 * 1000;
const MAX_CACHED = 1000;

/** Unix milliseconds from which the run may do nothing more. */
type EndsAt = number;
const UNKNOWN: EndsAt = 0;
const RUNNING: EndsAt = Infinity;

/** Unix milliseconds. */
function endOf(job: Job): EndsAt {
  if (job.status !== "completed" && job.status !== "failed") return RUNNING;
  return (job.completedAt ?? job.updatedAt) + FINISHED_GRACE_MS;
}

/** Over means that nothing is left to do for a container of the job. */
export type JobPhase = "pending" | "running" | "over";

export async function phaseOf(jobs: JobStore, jobId: string, nowMs: number): Promise<JobPhase> {
  const job = await jobs.find(jobId);
  if (!job || nowMs >= endOf(job)) return "over";
  return job.status === "pending" ? "pending" : "running";
}

/** Says whether the job, or the image, that a grant was made for is still there. */
export class RunLookup {
  readonly #stores: { jobs: JobStore; metadata: MetadataStore; versions: VersionStore };
  readonly #cache = new Map<string, { endsAt: Promise<EndsAt>; staleAt: number }>();

  constructor(stores: { jobs: JobStore; metadata: MetadataStore; versions: VersionStore }) {
    this.#stores = stores;
  }

  async isActive(grant: RunGrant, nowMs: number): Promise<boolean> {
    const id = JSON.stringify([grant.kind, grant.assetId, grant.versionId, grant.kind !== "thumbnail" && grant.jobId]);
    let known = this.#cache.get(id);
    if (!known || nowMs >= known.staleAt) {
      if (this.#cache.size >= MAX_CACHED) this.#cache.clear();
      known = { endsAt: this.#find(grant), staleAt: nowMs + CACHE_MS };
      this.#cache.set(id, known);
      known.endsAt.catch(() => this.#cache.delete(id));
    }
    return nowMs < (await known.endsAt);
  }

  async #find(grant: RunGrant): Promise<EndsAt> {
    const { jobs, metadata, versions } = this.#stores;
    if (grant.kind === "thumbnail") {
      const row = grant.versionId ? await versions.find(grant.versionId) : await metadata.find(grant.assetId);
      return row ? RUNNING : UNKNOWN;
    }
    const job = await jobs.find(grant.jobId);
    if (!job || !grantCoversJob(grant, job) || (job.versionId ?? undefined) !== grant.versionId) return UNKNOWN;
    return endOf(job);
  }
}
