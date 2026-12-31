import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, query } from "../request";
import type { AppEnv } from "../types";
import { accessCtx, authorizeJob, authorizeProject, authorizeWorkspace, deniedResponse, ownerIdOf } from "../auth/access";
import {
  jobResponseSchema, jobListResponseSchema, idParamSchema, scopedListQuerySchema,
} from "../../shared/openapi";
import type { ListResult } from "../asset/repository";
import { toJobResponse } from "./response";
import { hostingOnExtractionComplete } from "../site/hosting";
import { extractionMessageForJob } from "../extraction/handler";
import { queueLeftovers } from "../extraction/leftovers";
import {
  applyVerificationResult, VERIFICATION_JOB_TYPE, verificationMessageForJob, type VerificationDeps,
} from "../integrity/verification";
import { applyBackfillResult, BACKFILL_JOB_TYPE, backfillMessageForJob } from "../integrity/backfill";
import { applyVersionVerificationResult, versionVerificationMessageForJob } from "../asset/version-verification";
import { isSha256Hex } from "../asset/integrity";
import { openUpload } from "../asset/usecase/end-upload";
import type { Context } from "hono";
import { startOf } from "../container/grant";
import { problem } from "../errors";
import { jsonError, jsonResponse } from "../openapi";
import { classify, failMirror } from "./failure-class";
import type { Job } from "./model";
import { readStatusReport, type StatusReport } from "./report";
import { judgeReport, lastRunAfter } from "./last-run";
import { outOfRetries } from "./retry-budget";
import { startOver, tooManyStarts, tooManyStartsSpec } from "./start-limit";
import { recordIndexedArchive } from "./indexed-archive";

// --- Public API routes (mounted at /api/v1/jobs) ---

export const jobRoutes = new Hono<AppEnv>();

jobRoutes.get("/",
  describeRoute({
    tags: ["Jobs"],
    summary: "List jobs",
    description: "Anonymous callers see their own session's jobs. Authenticated callers see jobs in projects they have access to; narrow with ?projectId or ?workspaceId.",
    responses: {
      200: jsonResponse("Job list", jobListResponseSchema),
      404: jsonError("Scope not accessible"),
    },
  }),
  query(scopedListQuerySchema),
  async (c) => {
    const jobs = c.get("jobs");
    const user = c.get("user");
    const sessionId = c.get("sessionId");
    const { workspaceId, projectId, ...page } = c.req.valid("query");
    const answer = ({ items, cursor }: ListResult<Job>) => c.json({ jobs: items.map((job) => toJobResponse(job, c.get("restartedTypes"))), cursor });

    if (!user) {
      if (!sessionId) return c.json({ jobs: [], cursor: undefined });
      const result = await jobs.list({ ...page, scope: { kind: "session", sessionId } });
      return answer(result);
    }

    if (projectId) {
      const access = await authorizeProject(accessCtx(c), projectId, "read_job");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found" });
      const result = await jobs.list({ ...page, scope: { kind: "project", projectId } });
      return answer(result);
    }

    if (workspaceId) {
      const access = await authorizeWorkspace(accessCtx(c), workspaceId, "read");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found" });
      const result = await jobs.list({ ...page, scope: { kind: "workspace", workspaceId } });
      return answer(result);
    }

    const workspaceIds = (await c.get("tenancy").members.listForCaller()).map((m) => m.workspaceId);
    const result = await jobs.list({ ...page, scope: { kind: "visible", workspaceIds, ownerId: ownerIdOf(user) } });
    return answer(result);
  },
);

jobRoutes.get("/:id",
  describeRoute({
    tags: ["Jobs"],
    summary: "Get job progress",
    responses: {
      200: jsonResponse("Job details", jobResponseSchema),
      404: jsonError("Job not found"),
    },
  }),
  param(idParamSchema),
  async (c) => {
    const jobs = c.get("jobs");
    const { id } = c.req.valid("param");
    const access = await authorizeJob(accessCtx(c), await jobs.find(id), "read_job");
    if (!access.ok) return deniedResponse(c, access, { notFound: "job_not_found" });
    return c.json({ job: toJobResponse(access.value, c.get("restartedTypes")) });
  },
);

jobRoutes.post("/:id/retry",
  describeRoute({
    tags: ["Jobs"],
    summary: "Retry a stalled job",
    responses: {
      200: jsonResponse("Job restarted", jobResponseSchema),
      404: jsonError("Job not found"),
      409: jsonError("Unsupported job type, job already completed, nothing left to run, or the job changed meanwhile"),
      429: tooManyStartsSpec("job"),
    },
  }),
  param(idParamSchema),
  async (c) => {
    const jobs = c.get("jobs");
    const { id } = c.req.valid("param");
    const access = await authorizeJob(accessCtx(c), await jobs.find(id), "retry_job");
    if (!access.ok) return deniedResponse(c, access, { notFound: "job_not_found" });
    const job = access.value;
    if (job.type !== "archive-extraction" && job.type !== VERIFICATION_JOB_TYPE && job.type !== BACKFILL_JOB_TYPE) {
      return problem(c, "nothing_to_run", "This server does not run jobs of this type.");
    }
    if (job.status === "completed") {
      return problem(c, "job_completed", "Job already completed");
    }
    const restarted: Job = { ...job, status: "pending", retryCount: 0, restarts: 0, updatedAt: Date.now() };
    const refuseOrSave = async () => {
      const start = await startOver(c.get("requestLimits"), job.id, () => jobs.replace(job, restarted));
      if (start.ok) return null;
      return start.reason === "limited" ? tooManyStarts(c, start.retryAfterSeconds) : problem(c, "concurrent_change", "The job changed meanwhile");
    };

    if (job.type === VERIFICATION_JOB_TYPE) {
      // A rejected upload is gone and a verified one is settled: either way
      // there is nothing to run again.
      const message = job.versionId
        ? await versionVerificationMessageForJob(job, c.get("versions"))
        : await verificationMessageForJob(job, c.get("metadata"));
      if (!message) return problem(c, "nothing_to_run", "Nothing left to verify");
      const refused = await refuseOrSave();
      if (refused) return refused;
      await c.get("verificationQueue")?.send(message);
      return c.json({ job: toJobResponse(restarted, c.get("restartedTypes")) });
    }

    if (job.type === BACKFILL_JOB_TYPE) {
      // A row that is gone or already hashed has nothing to backfill. A job
      // closed because the object was missing can be re-armed here.
      const message = await backfillMessageForJob(job, c.get("metadata"), c.get("versions"));
      if (!message) return problem(c, "nothing_to_run", "Nothing left to verify");
      const refused = await refuseOrSave();
      if (refused) return refused;
      await c.get("backfillQueue")?.send(message);
      return c.json({ job: toJobResponse(restarted, c.get("restartedTypes")) });
    }

    const message = await extractionMessageForJob(job, c.get("metadata"), c.get("versions"));
    if (!message) return problem(c, "nothing_to_run", "Nothing left to extract");
    const refused = await refuseOrSave();
    if (refused) return refused;
    await c.get("extractionQueue")?.send(message);
    return c.json({ job: toJobResponse(restarted, c.get("restartedTypes")) });
  },
);

// --- Internal API routes (mounted at /api/internal/jobs) ---

export const jobInternalRoutes = new Hono<AppEnv>();

// POST /api/internal/jobs/:id/status — Container → Worker: update job status
jobInternalRoutes.post("/:id/status", async (c) => {
  const jobs = c.get("jobs");
  const id = c.req.param("id");
  let job = await jobs.find(id);
  if (!job) return jobGone(c, id);
  const report = await readStatusReport(c.req.raw.body);
  if (!report) return c.json({ error: "Invalid status report" }, 400);

  for (let tries = 0; tries < MAX_TRIES; tries++) {
    const answer = await applyReport(c, job, report);
    if (answer) return answer;
    job = await jobs.find(id);
    if (!job) return jobGone(c, id);
  }
  return c.json({ error: "The job keeps changing" }, 503);
});

async function jobGone(c: Context<AppEnv>, id: string): Promise<Response> {
  // Expiry deletes an asset's own job, whose ID is the asset's, with the
  // asset. An extractor that was still running left files behind. An open
  // upload has no rows either, and its bytes are not leftovers.
  if (/^[0-9a-f]{16}$/.test(id) && !(await isOpenUpload(c, id))) {
    await queueLeftovers(leftoverStores(c), { assetId: id });
  }
  return c.json({ error: "Job not found" }, 404);
}

/**
 * Whether the upload `id` can still become an asset. Its session cannot tell,
 * since it may outlive the completion. The write that uses up its reservation
 * adds the asset, so read the asset only after this: a completion in between
 * then shows in one of the two.
 */
async function isOpenUpload(c: Context<AppEnv>, id: string): Promise<boolean> {
  const session = await c.get("uploadSessions").find(id);
  if (!session) return false;
  // The ledger does not know the key of a session from before reservations.
  if (!session.reserved) return true;
  return (await c.get("blobRefs").find(openUpload(session).key))?.state === "uploading";
}

/** How often a report is judged again because the job changed meanwhile. */
const MAX_TRIES = 3;

/** Null when the job changed after it was read, and nothing was written. */
async function applyReport(c: Context<AppEnv>, job: Job, report: StatusReport): Promise<Response | null> {
  let body = report;
  const seen = { status: job.status, updatedAt: job.updatedAt };

  const extracts = job.type !== VERIFICATION_JOB_TYPE && job.type !== BACKFILL_JOB_TYPE;
  const grant = c.get("runGrant");
  const startedAt = grant ? startOf(grant) : null;
  const verdict = judgeReport(job, body.status, startedAt);
  // An end is final until Serve starts the job again. Otherwise a container
  // could reopen its job, and with it its access to the files, at any time. A
  // run that was superseded still wrote files, which are nobody's once the
  // asset or version is deleted.
  if (extracts && (verdict === "refuse" || job.status === "completed")) await queueLeftovers(leftoverStores(c), job);
  if (verdict === "refuse") return c.json({ error: "The job, or this run of it, has already ended" }, 409);
  // A completion was saved whole, so there is nothing left to do.
  if (extracts && job.status === "completed") return c.json({ ok: true });
  job.lastRun = lastRunAfter(job, body.status, startedAt, Date.now());

  // Hash verification (ADR-017 §2) and the hash backfill (P4) run the same
  // container mode: it reports the hash it computed, and what it means —
  // compared with a declared hash, or recorded as is — is decided here.
  if (!extracts) {
    if (body.status === "completed" && !(body.sha256 && isSha256Hex(body.sha256))) {
      return c.json({ error: "completed verification requires a 64-hex sha256" }, 400);
    }
    const report = body.status === "completed"
      ? { status: "completed" as const, sha256: body.sha256! }
      : body.status === "failed"
        ? { status: "failed" as const, error: body.error || "verification failed" }
        : { status: "running" as const };
    const deps = verificationDeps(c);
    const outcome = job.type === BACKFILL_JOB_TYPE
      ? await applyBackfillResult({ ...deps, versions: c.get("versions"), integrityBackfills: c.get("integrityBackfills") }, job, report)
      : job.versionId
        ? await applyVersionVerificationResult({ ...deps, versions: c.get("versions") }, job, report)
        : await applyVerificationResult(deps, job, report);
    return outcome === "changed" ? null : c.json({ ok: true, outcome });
  }

  // Its last steps may have failed the first time, so they run again. The numbers stay, and so does the reason.
  const again = verdict === "repeat";
  if (again) body = { status: body.status, error: job.error };

  job.status = body.status;
  job.updatedAt = Date.now();

  if (body.status === "running" && !job.startedAt) {
    job.startedAt = Date.now();
  }
  if (body.status !== "running" && !again) {
    job.completedAt = Date.now();
  }
  if (body.totalFiles !== undefined) {
    job.totalFiles = body.totalFiles;
  }
  if (body.fileCount !== undefined) {
    job.fileCount = body.fileCount;
  }
  if (body.extractedSize !== undefined) {
    job.extractedSize = body.extractedSize;
  }
  // A completed job shows only what its last run reported, not why an earlier
  // run stopped.
  if (body.error || body.status === "completed") {
    job.error = body.error;
  }
  // The container omits zero counters so a failure report cannot wipe real
  // progress; a completed job with nothing reported extracted nothing.
  if (body.status === "completed") {
    job.fileCount ??= 0;
    job.extractedSize ??= 0;
    job.failedFiles = body.failedFiles;
  }

  // Demo-mode assets expire `ttlSeconds` after upload, but extraction of a
  // large archive can outlive that window — the cleanup cron would delete
  // the asset mid-extraction and the container would abort at its next
  // existence check. While the job is making progress (the container posts
  // status every CHECKPOINT_EVERY entries), keep pushing the expiry forward;
  // completion also restarts the window so the extracted asset is actually
  // usable for a full TTL.
  // An expiry on a project's asset was set by a member, so it stays.
  const extendDemoExpiry = (asset: { expiresAt: number; projectId?: string }, ttl: number) => {
    if (!asset.projectId && asset.expiresAt > 0) {
      asset.expiresAt = Math.max(asset.expiresAt, Date.now() + ttl * 1000);
    }
  };

  // Mirror the job status onto its version for a version's job, onto the
  // asset otherwise (ADR-005). The rows go out in one atomic write (ADR-012
  // §3), because a job marked completed while its asset still says
  // "extracting" is exactly the drift the cleanup cron has to reconcile.
  //
  // A completion is saved whole or not at all. The container drops its
  // checkpoint once "completed" is acknowledged and nothing reports it again,
  // so when a read or the batch fails the answer is an error: the container
  // sends the report again, and the cron runs the job again after that, while
  // there is still something to extract. For any other status a failed read or
  // batch falls back to writing the job alone.
  const ttl = c.get("ttlSeconds");
  let unread = false;
  const readFailed = (e: unknown) => {
    if (body.status === "completed") throw e;
    unread = true;
    console.warn(`job ${job.id}: mirror read failed, saving job only:`, e);
    return null;
  };
  const row = await c.get("metadata").find(job.assetId).catch(readFailed);
  // The asset's own job extracts version 0. Once that is deleted there is no
  // row to mirror onto, and the asset belongs to its later versions (ADR-005).
  const originalDeleted = !job.versionId && row?.originalDeleted === true;
  const asset = originalDeleted ? null : row;
  const version = job.versionId
    ? await c.get("versions").find(job.versionId).catch(readFailed)
    : null;
  const mirror = job.versionId ? version : asset;
  classify(job, mirror);

  if (mirror && body.status === "running") {
    mirror.status = "extracting";
  }
  if (asset && mirror && body.container !== undefined) {
    recordIndexedArchive({ asset, version }, body.container);
  }
  if (mirror && body.status === "completed") {
    mirror.status = "ready";
    mirror.fileCount = job.fileCount;
    mirror.extractedSize = job.extractedSize;
  }
  if (body.status === "failed") {
    await failMirror({ storage: c.get("storage"), archives: c.get("archives"), archiveSettings: c.get("archiveSettings") }, job, { asset, version }, body.error ?? "reported by the extractor");
  }
  if (asset && (mirror || unread) && body.status !== "failed") {
    extendDemoExpiry(asset, ttl);
  }

  // `_headers` / `_redirects` (ADR-013 C3). The archive's control files only
  // exist once extraction has written them, so this is the moment to read and
  // parse them. They join the atomic write below: a row that is `ready` without
  // its rules would be served, and cached, without them.
  const hosting = body.status === "completed" && mirror
    ? await hostingOnExtractionComplete(c.get("storage"), job)
    : null;
  if (hosting && mirror) mirror.hosting = hosting;

  // Only together with its row: the cron's next run is what repairs a row that
  // was not read or not saved.
  const permanent = body.status === "failed" && body.permanent === true && mirror !== null;

  const writes = c.get("writes");
  let saved: boolean;
  if (!asset && !version) {
    saved = await writes.saveJob({ job, seen });
  } else {
    try {
      saved = await writes.saveJob({ job: permanent ? { ...job, ...outOfRetries(job) } : job, asset: asset ?? undefined, version: version ?? undefined, seen });
    } catch (e) {
      if (body.status === "completed") throw e;
      console.warn(`job ${job.id}: job+mirror write failed, saving job only:`, e);
      saved = await writes.saveJob({ job, seen });
    }
  }
  if (!saved) return null;

  // The asset (or version) was deleted while the extractor was running: by
  // its owner, by expiry, or because hash verification rejected the upload.
  // The delete cleared the prefix, but the extractor kept writing until its
  // next existence check. Its final report comes after its last file, so
  // queueing the prefix now catches them all.
  // The row is read again: a delete after the first read has queued the prefix
  // itself, but may have emptied it before the last key was written. When this
  // read fails the answer is an error, and the extractor reports again.
  // The reports before it queue the prefix too, for a run that dies without one.
  if (body.status !== "running" || !mirror) {
    await queueLeftovers(leftoverStores(c), job);
  }

  return c.json({ ok: true });
}

function leftoverStores(c: Context<AppEnv>) {
  return { metadata: c.get("metadata"), versions: c.get("versions"), pendingCleanup: c.get("pendingCleanup") };
}

function verificationDeps(c: Context<AppEnv>): VerificationDeps {
  return {
    jobs: c.get("jobs"),
    metadata: c.get("metadata"),
    writes: c.get("writes"),
    storage: c.get("storage"),
    pendingCleanup: c.get("pendingCleanup"),
    projects: c.get("projects"),
    siteHosts: c.get("siteHosts"),
    cache: c.get("cache"),
    customHostnames: c.get("customHostnames"),
    siteHostSuffix: c.get("siteHostSuffix"),
    blobRefs: c.get("blobRefs"),
    blobStorageEnabled: c.get("blobStorageEnabled"),
  };
}
