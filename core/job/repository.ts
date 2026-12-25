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
  list(options: ListOptions): Promise<ListResult<Job>>;
  listRetriable?(stuckThresholdMs: number, maxRetries: number, limit?: number): Promise<Job[]>;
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
