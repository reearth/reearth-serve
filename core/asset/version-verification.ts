/**
 * Hash verification of a version uploaded through a session (ADR-005,
 * ADR-017 §2). The same job type, queue and verifier as a first upload's
 * (core/integrity/verification.ts); the job names the version, and what it
 * settles is that version's row. A mismatch deletes the version and leaves
 * the asset and its other versions alone.
 */
import type { AssetMetadata, AssetVersion } from "./model";
import { ChecksumMismatchError, isSha256Hex } from "./integrity";
import type { VersionStore } from "./repository";
import { deleteVersion } from "./usecase/delete-version";
import { usageScopesFor } from "./usecase/shared";
import { originalKey } from "../blob/model";
import { retryDelaySeconds } from "../extraction/backoff";
import type { Job } from "../job/model";
import { touchPendingJob } from "../job/usecase";
import type { QueueMessage } from "../queue/port";
import type { ContextDeps, Deps } from "../types";
import {
  closedAsFailed, isClosed, newVerificationJob, VERIFICATION_JOB_TYPE,
  type VerificationMessage, type VerificationOutcome, type VerificationReport,
} from "../integrity/verification";

export type VersionVerificationMessage = VerificationMessage & { versionId: string };

type VersionVerificationDeps = Pick<
  ContextDeps, "jobs" | "metadata" | "versions" | "writes" | "storage" | "pendingCleanup" | "projects"
>;

export function isVersionVerification(message: VerificationMessage): message is VersionVerificationMessage {
  return typeof (message as Partial<VersionVerificationMessage>).versionId === "string";
}

export function newVersionVerificationJob(asset: AssetMetadata, version: Pick<AssetVersion, "id">, now: number): Job {
  return { ...newVerificationJob(asset, now), versionId: version.id };
}

export function versionVerificationMessage(job: Pick<Job, "id">, version: AssetVersion): VersionVerificationMessage {
  return {
    kind: VERIFICATION_JOB_TYPE, jobId: job.id, assetId: version.assetId, versionId: version.id, objectKey: originalKey(version),
  };
}

/** The message that re-runs `job`, or null when its version is gone or settled. */
export async function versionVerificationMessageForJob(job: Job, versions: VersionStore): Promise<VersionVerificationMessage | null> {
  const version = await pendingVersion(versions, job);
  return version && versionVerificationMessage(job, version);
}

async function pendingVersion(versions: VersionStore, job: Job): Promise<AssetVersion | null> {
  const version = job.versionId ? await versions.find(job.versionId) : null;
  return version?.assetId === job.assetId && version.integrity === "pending" ? version : null;
}

/** Settle the job from a verifier's report. Repeating a report changes nothing. */
export async function applyVersionVerificationResult(
  deps: VersionVerificationDeps, job: Job, report: VerificationReport, now = Date.now(),
): Promise<VerificationOutcome> {
  if (isClosed(job)) return "settled";
  const version = await pendingVersion(deps.versions, job);
  if (!version) {
    const gone = !job.versionId || !(await deps.versions.find(job.versionId));
    await deps.jobs.replace(job, gone
      ? closedAsFailed(job, "version no longer exists", now)
      : { ...job, status: "completed", updatedAt: now, completedAt: now });
    return "settled";
  }
  if (report.status === "running") {
    const running: Job = { ...job, status: "running", updatedAt: now, startedAt: job.startedAt ?? now };
    return (await deps.jobs.replace(job, running)) ? "running" : "changed";
  }
  if (report.status === "failed" || !isSha256Hex(report.sha256)) {
    const error = report.status === "failed" ? report.error : `verifier reported a malformed SHA-256: ${report.sha256}`;
    const failed: Job = { ...job, status: "failed", error, updatedAt: now, completedAt: now };
    return (await deps.jobs.replace(job, failed)) ? "retry" : "changed";
  }

  const computed = report.sha256.toLowerCase();
  if (version.sha256 && version.sha256 !== computed) {
    await rejectVersion(deps, job, version, version.sha256, computed, now);
    return "rejected";
  }
  await deps.writes.saveVerified({
    job: { ...job, status: "completed", updatedAt: now, completedAt: now, startedAt: job.startedAt ?? now },
    assetId: version.assetId, versionId: version.id, sha256: computed,
  });
  return "verified";
}

// The version goes before the jobs close: a crash in between leaves a job
// whose version is gone, which the next report closes. The other order could
// close the job and keep the bytes it rejected.
async function rejectVersion(
  deps: VersionVerificationDeps, job: Job, version: AssetVersion, declared: string, computed: string, now: number,
): Promise<void> {
  const asset = await deps.metadata.find(version.assetId);
  await deleteVersion(deps.versions, deps.metadata, deps.writes, version.assetId, version.id, {
    storage: deps.storage, pendingCleanup: deps.pendingCleanup, rejected: true,
    usageScopes: await usageScopesFor(deps.projects, asset?.projectId),
  });
  const extraction = version.jobId ? await deps.jobs.find(version.jobId) : null;
  if (extraction && extraction.status !== "completed") {
    await deps.jobs.replace(extraction, closedAsFailed(extraction, "upload rejected: SHA-256 mismatch", now));
  }
  // Over any other state: the version is gone, whatever another run reported.
  await deps.jobs.save(closedAsFailed(job, new ChecksumMismatchError(declared, computed).message, now));
  console.warn(`integrity: version ${version.id} rejected, declared ${declared} but stored bytes hash to ${computed}`);
}

const MISCONFIGURED_RETRY_DELAY_SECONDS = 300;

/** Each version gets this many verification jobs, each with its own retries, before the cron leaves it `pending`. */
const MAX_JOBS_PER_VERSION = 3;
const REOPENED_PER_RUN = 20;

/**
 * Cron step: a new job for each version still `pending` that no job is
 * verifying. A release that does not know versions have such jobs closes
 * them without a verdict, during an upgrade or after a rollback.
 */
export async function reopenVersionVerification(
  deps: Pick<Deps, "versions" | "metadata" | "jobs" | "verificationQueue" | "extractionStuckThresholdMs">, now = Date.now(),
): Promise<string[]> {
  const { versions, verificationQueue: queue } = deps;
  if (!queue || !versions.listUnverified) return [];
  const reopened: string[] = [];
  for (const version of await versions.listUnverified(now - deps.extractionStuckThresholdMs, MAX_JOBS_PER_VERSION, REOPENED_PER_RUN)) {
    const asset = await deps.metadata.find(version.assetId);
    if (!asset) continue;
    const job = newVersionVerificationJob(asset, version, now);
    await deps.jobs.save(job);
    await queue.send(versionVerificationMessage(job, version))
      .catch((e: unknown) => console.error(`Failed to enqueue verification job ${job.id}; the cron sends it again:`, e));
    reopened.push(version.id);
  }
  return reopened;
}

export async function handleVersionVerificationQueue(messages: QueueMessage<VerificationMessage>[], deps: Deps): Promise<void> {
  for (const message of messages) {
    if (!deps.containers.integrityVerifierAvailable) {
      console.error("Cannot verify uploads: no integrity verifier is configured");
      message.retry({ delaySeconds: MISCONFIGURED_RETRY_DELAY_SECONDS });
      continue;
    }
    const { jobId, assetId } = message.body;
    try {
      const job = await deps.jobs.find(jobId);
      if (job && job.type === VERIFICATION_JOB_TYPE && !isClosed(job)) {
        const version = await pendingVersion(deps.versions, job);
        if (!version) {
          await applyVersionVerificationResult(deps, job, { status: "running" });
        } else {
          // The row says where the bytes are, not the message: an older release sends one that names the asset's.
          const { objectKey } = versionVerificationMessage(job, version);
          const outcome = await deps.containers.verifyIntegrity({ jobId, assetId, objectKey });
          if ("sha256" in outcome) await applyVersionVerificationResult(deps, job, { status: "completed", sha256: outcome.sha256 });
        }
      }
      message.ack();
    } catch (e) {
      console.error(`Failed to verify job ${jobId} (attempt ${message.attempts}):`, e);
      await touchPendingJob(deps.jobs, jobId);
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}
