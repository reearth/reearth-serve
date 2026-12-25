import type { Job } from "../../shared/api";

/**
 * The job as a client sees it. One that completed without some of its files
 * says how many. That follows from its counts, so no row stores it.
 */
export function withFailedFiles(job: Job): Job {
  if (job.type !== "archive-extraction" || job.status !== "completed" || !job.error) return job;
  const failedFiles = (job.totalFiles ?? 0) - (job.fileCount ?? 0);
  return failedFiles > 0 ? { ...job, failedFiles } : job;
}
