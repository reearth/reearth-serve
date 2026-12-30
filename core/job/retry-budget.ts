import type { Deps } from "../types";
import type { Job, JobType } from "./model";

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

// effectiveRetryCount returns the retry budget already consumed by a stuck
// job. With lossless checkpoint resume, retry_count measures container
// deaths, not wasted work, and long extractions die for reasons unrelated
// to the job (deploy rollouts, infra blips). A death *after* measurable
// progress is not the same failure repeating, so the budget resets; only
// "died at the same point" repetitions accumulate toward MAX_RETRIES.
// Jobs whose markers never move (e.g. a single multi-GB entry) keep the
// plain cumulative count, same as before.
export function effectiveRetryCount(
  job: Pick<Job, "retryCount" | "fileCount" | "extractedSize" | "retryFileCount" | "retryExtractedSize">,
): number {
  const progressed =
    (job.fileCount ?? 0) > (job.retryFileCount ?? 0) ||
    (job.extractedSize ?? 0) > (job.retryExtractedSize ?? 0);
  return progressed ? 0 : (job.retryCount ?? 0);
}

/** Which limit the job has reached, if any. */
export function reachedLimit(job: Job, retryCount: number): string | null {
  if (retryCount >= MAX_RETRIES) return `Max retries (${MAX_RETRIES}) exceeded`;
  if ((job.restarts ?? 0) >= MAX_RESTARTS) return `Stopped after ${MAX_RESTARTS} restarts`;
  return null;
}

/** The types of jobs that this server starts again by itself. */
export function restartedTypes(
  deps: Pick<Deps, "cleanupScheduled" | "extractionQueue" | "verificationQueue" | "backfillQueue" | "containers">,
): ReadonlySet<JobType> {
  const types = new Set<JobType>();
  // Without the extraction queue the cleanup sends no job again, of any type.
  if (!deps.cleanupScheduled || !deps.extractionQueue) return types;
  const { archiveExtractorAvailable, integrityVerifierAvailable } = deps.containers;
  if (archiveExtractorAvailable) types.add("archive-extraction");
  if (integrityVerifierAvailable && deps.verificationQueue) types.add("integrity-verification");
  if (integrityVerifierAvailable && deps.backfillQueue) types.add("integrity-backfill");
  return types;
}

/** Whether the cleanup starts a failed job again. Its query can pass over a row whose counts are not numbers. */
export function willRetry(job: Job, restarted: ReadonlySet<JobType>): boolean {
  const { retryCount, restarts = 0, fileCount = 0, extractedSize = 0, retryFileCount = 0, retryExtractedSize = 0 } = job;
  return restarted.has(job.type)
    && [retryCount, restarts, fileCount, extractedSize, retryFileCount, retryExtractedSize].every(Number.isFinite)
    && reachedLimit(job, effectiveRetryCount(job)) === null;
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test("effectiveRetryCount keeps the cumulative count when nothing progressed", () => {
    expect(effectiveRetryCount({ retryCount: 3 })).toBe(3);
    expect(effectiveRetryCount({ retryCount: 3, fileCount: 0, extractedSize: 0 })).toBe(3);
    expect(
      effectiveRetryCount({
        retryCount: 4,
        fileCount: 100,
        retryFileCount: 100,
        extractedSize: 5000,
        retryExtractedSize: 5000,
      }),
    ).toBe(4);
  });

  test("effectiveRetryCount resets when fileCount moved past the last re-enqueue", () => {
    expect(effectiveRetryCount({ retryCount: 4, fileCount: 101, retryFileCount: 100 })).toBe(0);
    // Legacy jobs without markers: any progress counts.
    expect(effectiveRetryCount({ retryCount: 5, fileCount: 1 })).toBe(0);
  });

  test("effectiveRetryCount resets on byte progress even when fileCount is flat", () => {
    expect(
      effectiveRetryCount({
        retryCount: 2,
        fileCount: 100,
        retryFileCount: 100,
        extractedSize: 6000,
        retryExtractedSize: 5000,
      }),
    ).toBe(0);
  });

  test("effectiveRetryCount treats missing retryCount as zero", () => {
    expect(effectiveRetryCount({})).toBe(0);
  });
}
