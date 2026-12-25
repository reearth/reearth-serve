import type { Job } from "./model";
import type { StatusReport } from "./report";

/**
 * What to do with a report. A repeated end only runs its last steps again,
 * because they may have failed the first time.
 */
export type Verdict = "accept" | "repeat" | "refuse";

/**
 * Judges a report of the run that started at `startedAt` (Unix seconds, from
 * its signed grant), or of a caller with the shared secret (null).
 *
 * An end that a run reports is final for that run, also when Serve starts the
 * job again, and a run that a later one has replaced has no say any more.
 * When Serve gave up on a silent run, that run may still complete the job.
 */
export function judgeReport(job: Job, status: StatusReport["status"], startedAt: number | null): Verdict {
  const last = job.lastRun;
  const repeated = status !== "running" && status === job.status;
  if (startedAt !== null && last && startedAt <= last.startedAt) {
    if (startedAt < last.startedAt) return "refuse";
    if (last.endedAt !== undefined) return repeated ? "repeat" : "refuse";
  }
  if (job.status === "completed") return repeated ? "repeat" : "refuse";
  if (job.status !== "failed" || status === "completed") return "accept";
  return repeated ? "repeat" : "refuse";
}

/** The job's last run after a report that was not refused. */
export function lastRunAfter(job: Job, status: StatusReport["status"], startedAt: number | null, nowMs: number): Job["lastRun"] {
  if (startedAt === null) return job.lastRun;
  if (startedAt === job.lastRun?.startedAt && job.lastRun.endedAt !== undefined) return job.lastRun;
  return status === "running" ? { startedAt } : { startedAt, endedAt: nowMs };
}
