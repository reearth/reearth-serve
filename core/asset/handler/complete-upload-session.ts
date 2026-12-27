import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { validator as zValidator } from "hono-openapi";
import type { AppEnv } from "../../types";
import type { Context } from "hono";
import type { UploadPart } from "../model";
import type { Project } from "../../project/model";
import { toUploadResponse, toVersionResponse } from "../response";
import { isOriginal, usageScopes } from "../usecase/shared";
import { versionUploadResult } from "../usecase/version-row";
import {
  completeUploadSession, completeVersionUpload, endUpload, getAssetMetadata, isVersionUploadSession, openUpload, type VersionUploadSession,
} from "../usecase";
import { accessCtx, authorizeAsset, authorizeProject } from "../../auth/access";
import { denyAnonymousUpload, uploadScope } from "./shared";
import { assetUploadResultExamples, completeUploadExamples } from "../../openapi-examples";
import { completeUploadBodySchema, completedUploadResponseSchema, idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse, schemaRef } from "../../openapi";
import { waitingOrStopped } from "../../integrity/verification";
import { uploadErrorResponse } from "./errors";

const NOTHING_TO_COMPLETE = { error: "Upload session not found or file not yet uploaded" };

const INVALID_PARTS = { error: "The body must be JSON with `parts`, each with a `partNumber` and an `etag`" };

/** For multipart uploads the client sends the parts with their ETags. Read only once the caller may complete the session. */
async function completionParts(c: Context<AppEnv>): Promise<{ ok: true; parts?: UploadPart[] } | { ok: false }> {
  if (!(c.req.header("Content-Type") ?? "").includes("application/json")) return { ok: true };
  const body = completeUploadBodySchema.safeParse(await c.req.json().catch(() => undefined));
  return body.success ? { ok: true, parts: body.data.parts ?? undefined } : { ok: false };
}

/** Permission is decided again on the asset as it is now: it may have been moved, deleted or closed to the caller since the session began. */
async function completeVersion(c: Context<AppEnv>, session: VersionUploadSession): Promise<Response> {
  if (denyAnonymousUpload(c)) return c.json(NOTHING_TO_COMPLETE, 404);
  const deps = {
    sessions: c.get("uploadSessions"), metadata: c.get("metadata"), versions: c.get("versions"), writes: c.get("writes"),
    storage: c.get("storage"), presignedUrls: c.get("presignedUrls"), baseUrl: c.get("baseUrl"), siteHostSuffix: c.get("siteHostSuffix"),
    extractionQueue: c.get("extractionQueue"), thumbnailQueue: c.get("thumbnailQueue"), verificationQueue: c.get("verificationQueue"),
    archives: c.get("archives"), archiveSettings: c.get("archiveSettings"), blobRefs: c.get("blobRefs"), blobStorage: c.get("blobStorageEnabled"),
    storageUsage: c.get("storageUsage"),
  };
  const asset = await getAssetMetadata(deps.metadata, session.assetId);
  if (!asset) {
    await endUpload(deps, openUpload(session));
    return c.json(NOTHING_TO_COMPLETE, 404);
  }
  const access = await authorizeAsset(accessCtx(c), asset, "create_asset");
  if (!access.ok) return c.json(NOTHING_TO_COMPLETE, 404);

  const body = await completionParts(c);
  if (!body.ok) return c.json(INVALID_PARTS, 400);
  const result = await completeVersionUpload(deps, session, asset, {
    parts: body.parts,
    usageScopes: usageScopes(access.project),
    blobScope: uploadScope(c, access.project, asset.sessionId, session.sha256),
  });
  if (!result) return c.json(NOTHING_TO_COMPLETE, 404);
  return c.json({ ...result, version: toVersionResponse(result.version) }, 201);
}

/**
 * A completion ends its session, so a client that lost the answer asks again
 * for one that is gone. The upload ID is the version's ID: a caller who could
 * have completed the session gets the version, everyone else the same 404.
 */
async function completedVersion(c: Context<AppEnv>, uploadId: string): Promise<Response> {
  if (denyAnonymousUpload(c)) return c.json(NOTHING_TO_COMPLETE, 404);
  const version = await c.get("versions").find(uploadId);
  const asset = version && !isOriginal(version) && await getAssetMetadata(c.get("metadata"), version.assetId);
  if (!asset || !(await authorizeAsset(accessCtx(c), asset, "create_asset")).ok) return c.json(NOTHING_TO_COMPLETE, 404);
  const result = versionUploadResult(version, c.get("baseUrl"), c.get("siteHostSuffix"));
  return c.json({ ...result, version: toVersionResponse(result.version) }, 201);
}

export function registerCompleteUploadSessionRoute(app: Hono<AppEnv>) {
  app.post("/uploads/:id/complete",
    describeRoute({
      tags: ["Assets"],
      summary: "Complete upload session",
      description: "Confirm the upload and create the asset, or the version when the session came from `POST /api/v1/assets/{id}/uploads`. For multipart uploads, send parts with ETags in JSON body. Completing a version's session again returns the same version.",
      requestBody: {
        required: false,
        description: "Only read when Content-Type is application/json. Required for multipart sessions.",
        // This route reads its body only when there is one (no validator), so it points at the
        // named component directly; core/openapi.ts emits it from the registry.
        content: { "application/json": { schema: schemaRef(completeUploadBodySchema), examples: completeUploadExamples } },
      },
      responses: {
        201: jsonResponse("Upload completed", completedUploadResponseSchema, assetUploadResultExamples),
        400: jsonError("The body is not valid, or the uploaded content is labelled gzip but is not gzip data. Such an upload is discarded"),
        404: jsonError("Upload session not found, or the caller may not complete it"),
        409: jsonError("Version session: the asset's first upload is still being verified (`code: upload_under_verification`; complete again later), or that verification has stopped (`code: verification_stopped`)"),
        422: jsonError("The uploaded bytes do not match the declared SHA-256, or there are more of them than the declared size; nothing was stored"),
        413: jsonError("The request body is too large, or the upload exceeds a storage quota. The session stays open, so completing it again works once space is freed."),
      },
    }),
    zValidator("param", idParamSchema),
    async (c) => {
    const sessions = c.get("uploadSessions");
    const writes = c.get("writes");
    const storage = c.get("storage");
    const presignedUrls = c.get("presignedUrls");
    const ttlSeconds = c.get("ttlSeconds");
    const baseUrl = c.get("baseUrl");
    const { id } = c.req.valid("param");

    const session = await sessions.find(id);
    if (!session) return completedVersion(c, id);
    if (isVersionUploadSession(session)) {
      try {
        return await completeVersion(c, session);
      } catch (error) {
        const e = await waitingOrStopped(c.get("jobs"), error);
        const known = uploadErrorResponse(e);
        if (known) return c.json(known.body, known.status);
        throw e;
      }
    }

    // Re-verify that the completer still has access to the project the session
    // was created for. createUploadSession stamped the projectId after a
    // membership check; revisiting here closes the window where access could
    // have been revoked before completion.
    let project: Project | null = null;
    if (session.projectId) {
      const access = await authorizeProject(accessCtx(c), session.projectId, "create_asset");
      if (!access.ok) {
        const gone = !(await c.get("projects").find(session.projectId));
        if (gone) await endUpload({ sessions, blobRefs: c.get("blobRefs"), storage, presignedUrls }, openUpload(session));
        return c.json(NOTHING_TO_COMPLETE, 404);
      }
      project = access.value;
    } else if (denyAnonymousUpload(c)) {
      return c.json(NOTHING_TO_COMPLETE, 404);
    }

    const body = await completionParts(c);
    if (!body.ok) return c.json(INVALID_PARTS, 400);
    const { parts } = body;

    const sessionId = c.get("sessionId");
    const extractionQueue = c.get("extractionQueue");
    const thumbnailQueue = c.get("thumbnailQueue");
    let result;
    try {
      result = await completeUploadSession(sessions, writes, c.get("metadata"), storage, presignedUrls, session, ttlSeconds, baseUrl, parts, { sessionId, extractionQueue, verificationQueue: c.get("verificationQueue"), thumbnailQueue, usageScopes: usageScopes(project), siteHostSuffix: c.get("siteHostSuffix"), archives: c.get("archives"), archiveSettings: c.get("archiveSettings"), blobRefs: c.get("blobRefs"), blobStorage: c.get("blobStorageEnabled"), storageUsage: c.get("storageUsage") });
    } catch (e) {
      const known = uploadErrorResponse(e);
      if (known) return c.json(known.body, known.status);
      throw e;
    }
    if (!result) {
      return c.json(NOTHING_TO_COMPLETE, 404);
    }

    return c.json(toUploadResponse(result), 201);
  });
}
