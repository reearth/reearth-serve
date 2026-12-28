import type { CleanupPendingStore } from "./repository";
import { cleanupExpiredAssets, drainPendingCleanups, SubrequestBudget } from "./usecase";
import { endExpiredUploads, EXPIRED_UPLOADS_RESERVE } from "../asset/usecase/end-upload";
import { deleteResent, RESENT_RESERVE, SWEEP_RESERVE, sweepBlobs } from "../blob/usecase";
import { hostingOnExtractionComplete } from "../site/hosting";
import { purgeReleasedSiteHosts, releaseOutstandingCertificates } from "../site/usecase";
import { reconcileUsage } from "../usage/reconcile";
import type { Job } from "../job/model";
import type { JobStore } from "../job/repository";
import type { FileStorage, MetadataStore, VersionStore } from "../asset/repository";
import type { Deps } from "../types";
import { extractionMessageForJob, type ExtractionMessage } from "../extraction/handler";
import { queueLeftovers } from "../extraction/leftovers";
import {
  closedAsFailed, VERIFICATION_JOB_TYPE, verificationMessageForJob, type VerificationMessage,
} from "../integrity/verification";
import {
  BACKFILL_JOB_TYPE, backfillMessageForJob, enqueueIntegrityBackfill, type BackfillMessage,
} from "../integrity/backfill";
import { maintainOriginalVersions } from "../asset/original-versions";
import { reopenVersionVerification, versionVerificationMessageForJob } from "../asset/version-verification";
import type { JobQueue } from "../queue/port";
import { failMirror, reportsStatus } from "../job/failure-class";
import { resealAccessKeys } from "../compat/access-key";
import { sweepUploads } from "../compat/upload";
import { IMPORT_COST, runImports } from "../compat/import";
import { NOTICE_COST, sendNotices } from "../compat/notice";
import { purgeRequestLimits } from "../limits/usecase";
import { MAX_RESTARTS, MAX_RETRIES, outOfRetries } from "../job/retry-budget";

// As many small ones as the budget pays for, so more than the prefixes that the
// upload sweep can queue in one run.
const MAX_PREFIXES_PER_TICK = 200;

// Cap per-tick re-enqueue work so a backlog of failed jobs cannot blow the
// Workers subrequest budget and break the recovery loop itself.
const MAX_RETRIABLE_PER_TICK = 50;

// The part of a run's budget that each step may count on, however much the
// steps before it have to do. Whatever a step leaves goes to the next ones.
const QUEUE_SHARE = 45;
const RECOUNT_SHARE = 15;

// Expiry and the upload sweep both add to the queue. With this many prefixes in
// it, expiry gets a small share before the queue, and what the queue leaves
// after it. Not none: prefixes that the store refuses stay in the queue.
const LONG_QUEUE = 50;
const EXPIRY_SHARE_BESIDE_LONG_QUEUE = 45;

export async function handleScheduled(deps: Deps): Promise<void> {
  const { metadata, storage, jobs, versions, pendingCleanup: pending } = deps;

  // Share one budget across both cleanup paths — we don't want drainPending
  // to steal so much budget that expired assets never get processed. How much
  // there is to spend is a provider limit, so it comes from `deps.limits`
  // (Cloudflare: ~70% of the ~1000-subrequest scheduled cap, leaving room for
  // the retrigger path below).
  // Every step keeps back the shares of those after it: a steady flow of
  // expired assets would otherwise use up every run, and the others would never
  // get a turn. Those who asked for a delete, an import or a notice wait for it.
  const afterRecount = NOTICE_COST + IMPORT_COST;
  const afterSweep = RECOUNT_SHARE + afterRecount;
  const afterQueue = EXPIRED_UPLOADS_RESERVE + RESENT_RESERVE + SWEEP_RESERVE + afterSweep;
  const budget = new SubrequestBudget(deps.limits.subrequestBudget);

  // One step that fails must not keep the ones after it from running. The run
  // still fails at its end, so that the platform reports it.
  const failures: unknown[] = [];
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (e) {
      console.error(`Cleanup: ${name} failed, and the next run tries again:`, e);
      failures.push(e);
      return null;
    }
  };

  const waiting = await step("reading the queue", () => pending.list(LONG_QUEUE));
  budget.charge();
  const longQueue = waiting?.length === LONG_QUEUE;
  budget.hold(longQueue
    ? budget.cap - budget.spent - EXPIRY_SHARE_BESIDE_LONG_QUEUE
    : QUEUE_SHARE + afterQueue);

  const expire = async () => {
    const result = await step("deleting expired assets", () => cleanupExpiredAssets(metadata, storage, jobs, deps, {
      maxAssets: 100,
      budget,
    }));
    failures.push(...(result?.failures ?? []));
    if (result && (result.deletedAssets.length > 0 || result.budgetExhausted)) {
      const suffix = result.budgetExhausted ? " (budget exhausted — resuming next tick)" : "";
      console.log(`Cleanup: deleted ${result.deletedAssets.length} expired assets${suffix}`);
    }
  };
  await expire();

  const swept = await step("sweeping uploads", () => sweepUploads(deps, Date.now()));
  if (swept && swept.sessions + swept.claims + swept.leases > 0) {
    console.log(`Cleanup: swept ${swept.sessions} expired compat uploads, ${swept.claims} stale claims, ${swept.leases} stale leases`);
  }

  const { compatS3 } = deps;
  if (compatS3) {
    const { resealed, unreadable } = await step("resealing access keys", () => resealAccessKeys(deps.compat.accessKeys, compatS3.secrets))
      ?? { resealed: 0, unreadable: 0 };
    if (resealed > 0) console.log(`Cleanup: resealed ${resealed} compat access keys under the active key`);
    if (unreadable > 0) console.error(`Cleanup: ${unreadable} compat access keys do not open under COMPAT_SECRET_KEYS`);
  }

  // Drain R2 prefixes that earlier DELETE requests couldn't finish inline.
  budget.hold(afterQueue);
  const drainResult = await step("emptying queued prefixes", () => drainPendingCleanups(storage, pending, budget, { maxPrefixes: MAX_PREFIXES_PER_TICK }));
  failures.push(...(drainResult?.failures ?? []));
  if (drainResult && (drainResult.drainedPrefixes.length > 0 || drainResult.budgetExhausted)) {
    const suffix = drainResult.budgetExhausted ? " (budget exhausted — resuming next tick)" : "";
    console.log(`Cleanup: drained ${drainResult.drainedPrefixes.length} pending prefixes${suffix}`);
  }
  if (longQueue) await expire();
  await step("counting what still waits", () => logBacklog(pending, budget));

  budget.hold(RESENT_RESERVE + SWEEP_RESERVE + afterSweep);
  const ended = await step("ending expired uploads", () => endExpiredUploads({ ...deps, sessions: deps.uploadSessions }, budget));
  if (ended) console.log(`Cleanup: ${ended} uploads whose links have expired are over`);

  budget.hold(SWEEP_RESERVE + afterSweep);
  const resent = await step("deleting files sent again", () => deleteResent(deps, budget));
  if (resent) console.log(`Cleanup: ${resent} keys of deleted originals are settled, now that their links have expired`);

  // Stored originals (ADR-017 §5): objects past their grace period with no
  // reference, and one page of orphan reconciliation.
  budget.hold(afterSweep);
  const blobs = await step("sweeping stored originals", () => sweepBlobs({ blobRefs: deps.blobRefs, storage, cache: deps.cache }, budget));
  if (blobs && (blobs.swept.length + blobs.orphans.length > 0 || blobs.budgetExhausted)) {
    const suffix = blobs.budgetExhausted ? " (budget exhausted — resuming next tick)" : "";
    console.log(
      `Cleanup: blobs: ${blobs.swept.length} unreferenced and ${blobs.orphans.length} orphaned objects deleted${suffix}`,
    );
  }

  // SHA-256 backfill of rows stored before ADR-017 (P4). Lowest priority of
  // the budgeted steps, so it gets what the cleanup and the blob sweeps left.
  // A few jobs at a time: each run is a whole-object read in the extractor
  // container, competing with extraction and verification for instances.
  const backfill = await step("queueing the integrity backfill", () => enqueueIntegrityBackfill(deps, budget, deps.backfillSettings));
  if (backfill && (backfill.enqueued.length > 0 || backfill.budgetExhausted)) {
    const suffix = backfill.budgetExhausted ? " (budget exhausted — resuming next tick)" : "";
    console.log(`Cleanup: integrity backfill — ${backfill.enqueued.length} jobs enqueued${suffix}`);
  }

  await step("maintaining version 0", () => maintainOriginalVersions(deps.originalVersions, budget));

  // Released site names whose 30-day cooldown has run out (ADR-013 B3). One
  // indexed DELETE; the name becomes claimable again only here, which is what
  // makes the cooldown a real window rather than a suggestion.
  const siteHostDeps = {
    hosts: deps.siteHosts, cache: deps.cache, suffix: deps.siteHostSuffix, provisioner: deps.customHostnames,
  };
  // Certificates of released custom domains that a release could not give up
  // (provider error, or the process died right after the delete committed).
  // Before the purge, so a row is retried for its whole cooldown.
  const certificates = await step("releasing certificates", () => releaseOutstandingCertificates(siteHostDeps));
  if (certificates && certificates.length > 0) {
    console.log(`Cleanup: released ${certificates.length} outstanding custom-domain certificates`);
  }
  const purged = await step("purging released site hosts", () => purgeReleasedSiteHosts(siteHostDeps));
  if (purged && purged.length > 0) {
    console.log(`Cleanup: purged ${purged.length} released site hosts past their cooldown`);
  }

  budget.hold(afterRecount);
  await step("recounting storage usage", () => reconcileUsage(deps.usageLedger, budget));

  // Self-heal: the job row and the asset row are written together now, but
  // rows written before that (or by a partially-applied older release) can
  // still be stuck at "extracting" while the job says "completed". The
  // retrigger path only chases pending/failed jobs, so without this step the
  // drift never resolves on its own.
  await step("healing stuck assets", () => reconcileStuckAssets(metadata, jobs, storage));

  const reopened = await step("reopening version verification", () => reopenVersionVerification(deps));
  if (reopened && reopened.length > 0) console.log(`Cleanup: ${reopened.length} versions given a new verification job`);

  // Re-trigger pending/failed/stuck extraction and verification jobs via queue
  const { extractionQueue } = deps;
  if (extractionQueue) {
    const unsettled = await step("sending jobs again", () => retriggerPendingJobs(deps, {
      extraction: extractionQueue,
      verification: deps.verificationQueue,
      backfill: deps.backfillQueue,
    }));
    failures.push(...(unsettled ?? []));
  }

  await step("purging request limits", () => purgeRequestLimits(deps.requestLimits));

  budget.hold(IMPORT_COST);
  const notices = await step("sending archive notices", () => sendNotices(deps, budget));
  if (notices && notices.sent + notices.dropped + notices.failed > 0) {
    console.log(`Compat: ${notices.sent} archive notices sent, ${notices.dropped} dropped, ${notices.failed} given up`);
  }

  // Last, because one import may read for minutes.
  budget.release();
  const imports = await step("importing upstream objects", () => runImports(deps, budget));
  if (imports && imports.done + imports.skipped + imports.failed + imports.retried + imports.interrupted > 0) {
    console.log(`Compat: ${imports.done} upstream objects imported, ${imports.skipped} skipped, ${imports.failed} failed, ${imports.retried + imports.interrupted} to retry`);
  }

  if (failures.length > 0) throw new AggregateError(failures, `Cleanup steps failed: ${failures.map(String).join("; ")}`);
}

/** So that a backlog shows before it costs storage: counts and ages only. */
async function logBacklog(pending: CleanupPendingStore, budget: SubrequestBudget): Promise<void> {
  const now = Date.now();
  const backlog = await pending.backlog?.(now);
  budget.charge();
  if (!backlog) return;
  const minutes = (since: number) => Math.floor((now - since) / 60_000);
  const { expired, queued } = backlog;
  if (expired.count > 0) console.warn(`Cleanup: ${expired.count} expired assets still wait, the oldest for ${minutes(expired.since)} minutes`);
  if (queued.count > 0) console.warn(`Cleanup: ${queued.count} queued prefixes still wait, the oldest for ${minutes(queued.since)} minutes since it was queued or last tried`);
}

async function reconcileStuckAssets(metadata: MetadataStore, jobs: JobStore, storage: FileStorage): Promise<void> {
  if (!jobs.listStuckAssets) return;
  const stuck = await jobs.listStuckAssets(20);
  if (stuck.length === 0) return;

  for (const job of stuck) {
    const asset = await metadata.find(job.assetId);
    if (!asset) continue;
    // Re-check the drift — the asset might have been healed by another
    // tick, or its status might have moved for unrelated reasons.
    if (asset.status !== "extracting" && asset.status !== "pending") continue;

    asset.status = "ready";
    if (job.fileCount !== undefined) asset.fileCount = job.fileCount;
    if (job.extractedSize !== undefined) asset.extractedSize = job.extractedSize;
    asset.hosting = (await hostingOnExtractionComplete(storage, job)) ?? asset.hosting;

    await metadata.updateExtraction(asset);
    console.log(`Reconciled stuck asset ${asset.id}: status=extracting → ready (job ${job.id} already completed)`);
  }
}

// effectiveRetryCount returns the retry budget already consumed by a stuck
// job. With lossless checkpoint resume, retry_count measures container
// deaths, not wasted work — and long extractions die for reasons unrelated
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
function reachedLimit(job: Job, retryCount: number): string | null {
  if (retryCount >= MAX_RETRIES) return `Max retries (${MAX_RETRIES}) exceeded`;
  if ((job.restarts ?? 0) >= MAX_RESTARTS) return `Stopped after ${MAX_RESTARTS} restarts`;
  return null;
}

function limitError(message: string, lastError?: string): string {
  if (!lastError) return message;
  return lastError.startsWith(message) ? lastError : `${message}; last reported error: ${lastError}`;
}

type RetryQueues = {
  extraction: JobQueue<ExtractionMessage>;
  verification: JobQueue<VerificationMessage> | null;
  backfill: JobQueue<BackfillMessage> | null;
};

async function retriggerPendingJobs(deps: Deps, queues: RetryQueues): Promise<unknown[]> {
  const { jobs, extractionStuckThresholdMs: stuckThresholdMs } = deps;
  if (!jobs.listRetriable) return [];
  const retriableJobs = await jobs.listRetriable(stuckThresholdMs, MAX_RETRIES, MAX_RETRIABLE_PER_TICK);

  const failures: unknown[] = [];
  // Before any of them is handled: a job that ends the whole run has to go to
  // the back as well, or it would keep its place in front of the others.
  if (retriableJobs.length > 0) {
    try {
      await jobs.markTried?.(retriableJobs, Date.now());
    } catch (e) {
      console.error("Cleanup: could not record which jobs are tried:", e);
      failures.push(e);
    }
  }
  for (const job of retriableJobs) {
    try {
      await retriggerJob(job, deps, queues);
    } catch (e) {
      console.error(`Cleanup: could not settle job ${job.id}, and the next run tries again:`, e);
      failures.push(e);
    }
  }
  return failures;
}

async function retriggerJob(job: Job, deps: Deps, queues: RetryQueues): Promise<void> {
  const { metadata, versions, jobs, writes } = deps;
  const retryCount = effectiveRetryCount(job);

  // Mark as permanently failed at a limit (plain `failed` jobs with budget
  // left are retriable by design).
  const limit = reachedLimit(job, retryCount);
  if (limit) {
    const updatedJob: Job = {
      ...job,
      status: "failed",
      ...outOfRetries(job),
      error: limitError(limit, job.error),
      updatedAt: Date.now(),
      completedAt: Date.now(),
    };
    if (!reportsStatus(job)) {
      // Out of retries means the object could not be read, not that it is
      // wrong: the row stays as it was, and the closed job says so.
      if (await jobs.replace(job, updatedJob)) console.log(`Marked ${job.type} job ${job.id} (asset ${job.assetId}) as permanently failed: ${limit}`);
      return;
    }
    const asset = await metadata.find(job.assetId);
    const version = job.versionId ? await versions.find(job.versionId) : null;
    await failMirror(deps, updatedJob, { asset, version }, limit);
    await queueLeftovers(deps, job);
    // Job and its mirror in one atomic write (ADR-012 §3).
    await writes.saveJob({ job: updatedJob, ...(job.versionId ? { version: version ?? undefined } : { asset: asset ?? undefined }), seen: job });
    return;
  }

  const send = await prepareResend(job, deps, queues);
  if (send === "nothing") {
    // The asset or version is gone (or, for verification and backfill,
    // already settled):
    // close the job instead of finding it again every tick, where it would
    // take one of the MAX_RETRIABLE_PER_TICK slots forever.
    const closed = closedAsFailed(job, "nothing left to run: the asset or version is gone, or already settled", Date.now());
    if (await jobs.replace(job, closed)) console.log(`Closed job ${job.id} (asset ${job.assetId}): nothing left to run`);
    return;
  }
  if (!send) return;

  // The incremented retry count (reset to zero first if the job progressed)
  // and the progress markers this re-enqueue happened at.
  const updatedJob: Job = {
    ...job,
    retryCount: retryCount + 1,
    restarts: (job.restarts ?? 0) + 1,
    retryFileCount: job.fileCount ?? 0,
    retryExtractedSize: job.extractedSize ?? 0,
    status: "pending",
    updatedAt: Date.now(),
  };
  // Saved before the message goes out, so that no run starts without being
  // counted. A run that reported meanwhile is left alone until the next tick.
  if (!(await jobs.replace(job, updatedJob))) return;
  try {
    await send();
  } catch (e) {
    console.error(`Failed to enqueue ${job.type} for job ${job.id} (retry budget preserved):`, e);
    // The save dropped the mark that this job was tried, and without it the job
    // would keep its place in front of the others.
    if (await jobs.replace(updatedJob, job)) await jobs.markTried?.([job], Date.now());
    return;
  }
  console.log(`Re-enqueued ${job.type} for job ${job.id} (retry ${updatedJob.retryCount}/${MAX_RETRIES})`);
}

/**
 * How to send the message that runs `job` again. "nothing" when there is
 * nothing left to run, and null when it cannot be sent now.
 */
async function prepareResend(
  job: Job,
  deps: Pick<Deps, "metadata" | "versions" | "pendingCleanup">,
  queues: RetryQueues,
): Promise<(() => Promise<unknown>) | "nothing" | null> {
  const { metadata, versions } = deps;
  const { extraction, verification, backfill } = queues;
  try {
    if (job.type === VERIFICATION_JOB_TYPE) {
      if (!verification) return null;
      const message = job.versionId
        ? await versionVerificationMessageForJob(job, versions)
        : await verificationMessageForJob(job, metadata);
      return message ? () => verification.send(message) : "nothing";
    }
    if (job.type === BACKFILL_JOB_TYPE) {
      if (!backfill) return null;
      const message = await backfillMessageForJob(job, metadata, versions);
      return message ? () => backfill.send(message) : "nothing";
    }
    const message = await extractionMessageForJob(job, metadata, versions);
    if (message) return () => extraction.send(message);
    await queueLeftovers(deps, job);
    return "nothing";
  } catch (e) {
    console.error(`Failed to prepare ${job.type} for job ${job.id} (retry budget preserved):`, e);
    return null;
  }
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
