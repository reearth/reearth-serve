import type { Job } from "../../shared/api";

export const MAX_RETRIES = 5;

/**
 * What a job row holds once the cleanup cron must leave it alone. The cron's
 * query takes a job back when its counts moved past the last re-enqueue, so the
 * markers move along with the count.
 */
export function outOfRetries(job: Pick<Job, "fileCount" | "extractedSize">): Pick<Job, "retryCount" | "retryFileCount" | "retryExtractedSize"> {
  return { retryCount: MAX_RETRIES + 1, retryFileCount: job.fileCount ?? 0, retryExtractedSize: job.extractedSize ?? 0 };
}
