import { problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { originalKey } from "../../blob/model";
import { getAssetMetadata } from "../usecase";
import { extractionCompleted } from "../model";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { denyAnonymousUpload } from "./shared";
import { jobResponseSchema, idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";
import { failureClassOf } from "../../job/failure-class";
import { toJobResponse } from "../../job/response";
import { isOpen, type Job } from "../../job/model";
import { startOver, tooManyStarts, tooManyStartsSpec, type StartResult } from "../../job/start-limit";

export function registerExtractRoute(app: Hono<AppEnv>) {
  app.post("/:id/extract",
    describeRoute({
      tags: ["Assets"],
      summary: "Start archive extraction",
      responses: {
        200: jsonResponse("Existing extraction job", jobResponseSchema),
        201: jsonResponse("Extraction job created", jobResponseSchema),
        400: jsonError("The asset's first upload is not an archive (`asset_not_archive`)"),
        401: jsonError("Anonymous upload disabled, or invalid token / session ID"),
        404: jsonError("Asset not found"),
        409: jsonError("The asset or its job changed during the request (`concurrent_change`), the asset's first upload was already extracted (`already_extracted`), or the first upload was deleted (`original_deleted`)"),
        429: tooManyStartsSpec("extraction job"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      const denied = denyAnonymousUpload(c);
      if (denied) return denied;

      const metadata = c.get("metadata");
      const jobs = c.get("jobs");
      const extractionQueue = c.get("extractionQueue");
      const { id } = c.req.valid("param");

    // Read before the asset: a run that ends in between then shows in the
    // asset, or makes the save below fail.
    const existingJob = await jobs.find(id);
    const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "extract_asset");
    if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
    const asset = access.value;

    if (asset.originalDeleted) return problem(c, "original_deleted", "The asset's first upload was deleted");

    if (asset.type !== "archive" || !asset.archiveFormat) {
      return problem(c, "asset_not_archive", "The asset's first upload is not an archive.");
    }

    if (extractionCompleted(asset)) {
      return problem(c, "already_extracted", "The asset's first upload was already extracted.");
    }

    // If a job already exists and is pending/running, return it
    if (existingJob && isOpen(existingJob)) return c.json({ job: toJobResponse(existingJob, c.get("restartedTypes")) });

    // Create new extraction job
    const now = Date.now();
    const sessionId = c.get("sessionId");
    const job: Job = {
      id,
      assetId: id,
      type: "archive-extraction",
      status: "pending",
      failureClass: failureClassOf("archive-extraction", asset.archiveFormat),
      createdAt: now,
      updatedAt: now,
      ...(sessionId && { sessionId }),
      ...(asset.projectId && { projectId: asset.projectId }),
      // The row is the same one, so a run that has ended stays ended.
      ...(existingJob?.lastRun && { lastRun: existingJob.lastRun }),
    };
    // Update asset status
    asset.status = "pending";
    asset.jobId = id;
    // Job row and its asset mirror in one atomic write (ADR-012 §3).
    const save = () => c.get("writes").saveJob({ job, asset, seen: existingJob, needsOriginal: true });
    // The first extraction is not a repetition.
    const start: StartResult = existingJob
      ? await startOver(c.get("requestLimits"), id, save)
      : (await save()) ? { ok: true } : { ok: false, reason: "changed" };
    if (!start.ok) {
      const current = await jobs.find(id);
      if (current && isOpen(current)) return c.json({ job: toJobResponse(current, c.get("restartedTypes")) });
      return start.reason === "limited"
        ? tooManyStarts(c, start.retryAfterSeconds)
        : problem(c, "concurrent_change", "The asset or its job changed meanwhile. Send the request again.");
    }

    // Enqueue
    if (extractionQueue) {
      await extractionQueue.send({
        jobId: id,
        assetId: id,
        archiveKey: originalKey(asset),
        archiveFilename: asset.filename,
        archiveFormat: asset.archiveFormat,
      });
    }

    return c.json({ job: toJobResponse(job, c.get("restartedTypes")) }, 201);
  });
}
