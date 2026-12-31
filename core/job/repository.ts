import type { Job, JobType } from "./model";
import type { ListOptions, ListResult } from "../asset/repository";

export interface JobStore {
  save(job: Job): Promise<void>;
  /**
   * Writes `next` only while the job is as it was `seen`. False when it has
   * another state by now, or is gone, and nothing was written.
   */
  replace(seen: Pick<Job, "status" | "updatedAt">, next: Job): Promise<boolean>;
  find(id: string): Promise<Job | null>;
  /** The newest job of `type` for an asset. */
  findForAsset(assetId: string, type: JobType): Promise<Job | null>;
  delete(id: string): Promise<void>;
  /**
   * Deletes those of the jobs that neither wait nor run. The others are what
   * finds the files that their run may still leave behind.
   */
  deleteEnded(ids: string[]): Promise<void>;
  list(options: ListOptions): Promise<ListResult<Job>>;
  /** Jobs to send again or to close, the least recently changed or tried first. */
  listRetriable?(stuckThresholdMs: number, maxRetries: number, limit?: number): Promise<Job[]>;
  /** Records a try of `jobs` at `at`, for the order of `listRetriable`. One that changed since it was read is left alone. */
  markTried?(jobs: Pick<Job, "id" | "updatedAt">[], at: number): Promise<void>;
  /**
   * Return assets' own jobs (not versions' jobs, which never mirror onto the
   * asset) marked `completed` whose associated asset is still stuck
   * in `pending`/`extracting`. That drift happens when the internal
   * status callback successfully wrote the job row but then failed to
   * write the asset row (two separate D1 statements). Cron uses this to
   * self-heal so an extracted asset doesn't appear to be still
   * extracting indefinitely.
   */
  listStuckAssets?(limit: number): Promise<Job[]>;
}
