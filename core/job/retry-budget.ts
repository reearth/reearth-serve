import type { Job } from "../../shared/api";

export const MAX_RETRIES = 5;

/**
 * How often the cleanup cron starts one job over in all. Progress gives a job
 * its retries back, so without this a job that never completes would run for
 * ever. A long extraction is stopped by deployments, crashes and its own retry
 * limit, far less often than this.
 */
export const MAX_RESTARTS = 100;

/**
 * What a job row holds once the cleanup cron must leave it alone. The cron's
 * query takes a job back when its counts moved past the last re-enqueue, so the
 * markers move along with the count.
 */
export function outOfRetries(job: Pick<Job, "fileCount" | "extractedSize">): Pick<Job, "retryCount" | "retryFileCount" | "retryExtractedSize"> {
  return { retryCount: MAX_RETRIES + 1, retryFileCount: job.fileCount ?? 0, retryExtractedSize: job.extractedSize ?? 0 };
}
