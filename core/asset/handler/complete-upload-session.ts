import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { invalidRequest, problem } from "../../errors";
import type { UploadPart } from "../model";
import { toUploadResponse, toVersionResponse } from "../response";
import { isOriginal, usageScopes } from "../usecase/shared";
import { assetUploadResult } from "../usecase/complete-upload-session";
import { versionUploadResult } from "../usecase/version-row";
import {
  completeUploadSession, completeVersionUpload, getAssetMetadata, isVersionUploadSession, type VersionUploadSession,
} from "../usecase";
import { accessCtx, authorizeAsset } from "../../auth/access";
import { denyAnonymousUpload, uploadScope } from "./shared";
import { assetUploadResultExamples, completeUploadExamples } from "../../openapi-examples";
import { completeUploadBodySchema, completedUploadResponseSchema, idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse, schemaRef } from "../../openapi";
import { waitingOrStopped } from "../../integrity/verification";
import { uploadErrorResponse } from "./errors";
import { authorizeAssetUpload, authorizeVersionUpload } from "./upload-access";

const NOTHING_TO_COMPLETE = "Upload session not found or file not yet uploaded";

function nothingToComplete(c: Context<AppEnv>) {
  return problem(c, "upload_not_found", NOTHING_TO_COMPLETE);
}

/** For multipart uploads the client sends the parts with their ETags. Read only once the caller may complete the session. */
async function completionParts(c: Context<AppEnv>): Promise<{ parts?: UploadPart[] } | Response> {
  if (!(c.req.header("Content-Type") ?? "").includes("application/json")) return {};
  let json: unknown;
  try {
    json = await c.req.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return problem(c, "invalid_json", "Malformed JSON in request body.");
  }
  const body = completeUploadBodySchema.safeParse(json);
  return body.success ? { parts: body.data.parts ?? undefined } : invalidRequest(body.error.issues);
}

async function completeVersion(c: Context<AppEnv>, session: VersionUploadSession): Promise<Response> {
  const access = await authorizeVersionUpload(c, session);
  if (!access) return nothingToComplete(c);
  const { asset, project } = access;
  const deps = {
    sessions: c.get("uploadSessions"), metadata: c.get("metadata"), versions: c.get("versions"), writes: c.get("writes"),
    storage: c.get("storage"), presignedUrls: c.get("presignedUrls"), baseUrl: c.get("baseUrl"), siteHostSuffix: c.get("siteHostSuffix"),
    extractionQueue: c.get("extractionQueue"), thumbnailQueue: c.get("thumbnailQueue"), verificationQueue: c.get("verificationQueue"),
    archives: c.get("archives"), archiveSettings: c.get("archiveSettings"), blobRefs: c.get("blobRefs"), blobStorage: c.get("blobStorageEnabled"),
    storageUsage: c.get("storageUsage"),
  };

  const body = await completionParts(c);
  if (body instanceof Response) return body;
  const result = await completeVersionUpload(deps, session, asset, {
    parts: body.parts,
    usageScopes: usageScopes(project),
    blobScope: uploadScope(c, project, asset.sessionId, session.sha256),
  });
  if (!result) return nothingToComplete(c);
  return c.json({ ...result, version: toVersionResponse(result.version) }, 201);
}

async function replayAsset(c: Context<AppEnv>, result: ReturnType<typeof assetUploadResult>) {
  const ctx = accessCtx(c);
  if (!(await authorizeAsset(ctx, result.asset, "create_asset")).ok ||
      !(await authorizeAsset(ctx, result.asset, "read_asset")).ok) return nothingToComplete(c);

  // The stored row also carries settings, later edits and SQL nulls absent at creation.
  const { asset, ...urls } = toUploadResponse(result);
  const { id, filename, contentType, size, createdAt, expiresAt, contentEncoding, originalSize, type, status,
    archiveFormat, jobId, sha256, integrity, sessionId, projectId, container, hosting } = asset;
  return c.json({ ...urls, asset: {
    id, filename, contentType, size, createdAt, expiresAt, contentEncoding, originalSize,
    type: type ?? undefined, status: status ?? undefined, archiveFormat, jobId, sha256, integrity,
    sessionId: sessionId ?? undefined, projectId: projectId ?? undefined, container, hosting,
  } }, 201);
}

async function completedUpload(c: Context<AppEnv>, uploadId: string): Promise<Response> {
  if (denyAnonymousUpload(c)) return nothingToComplete(c);
  const version = await c.get("versions").find(uploadId);
  if (!version) {
    const asset = await getAssetMetadata(c.get("metadata"), uploadId);
    return asset ? replayAsset(c, assetUploadResult(asset, c.get("baseUrl"), c.get("siteHostSuffix"))) : nothingToComplete(c);
  }
  const asset = !isOriginal(version) && await getAssetMetadata(c.get("metadata"), version.assetId);
  if (!asset || !(await authorizeAsset(accessCtx(c), asset, "create_asset")).ok) return nothingToComplete(c);
  const result = versionUploadResult(version, c.get("baseUrl"), c.get("siteHostSuffix"));
  return c.json({ ...result, version: toVersionResponse(result.version) }, 201);
}

export function registerCompleteUploadSessionRoute(app: Hono<AppEnv>) {
  app.post("/uploads/:id/complete",
    describeRoute({
      tags: ["Assets"],
      summary: "Complete upload session",
      description: "Confirm the upload and create the asset, or the version when the session came from `POST /api/v1/assets/{id}/uploads`. For multipart uploads, send parts with ETags in JSON body. Repeat completion to get the same version or the current asset. An asset retry requires both create and read access. Correct the parts and retry after `400 invalid_parts`. An upload whose content is refused (`400` or `422`) cannot be completed any more. Later calls get the same answer while the server has a record of the refusal. Without one, the file is checked again if the upload is still open, and the answer is `404` if it is not. Under a storage quota, an upload in parts then gives its room back as soon as its file is deleted, and an upload of a single file from an hour after its URL expired.",
      requestBody: {
        required: false,
        description: "Only read when Content-Type is application/json. Required for multipart sessions.",
        // This route reads its body only when there is one (no validator), so it points at the
        // named component directly; core/openapi.ts emits it from the registry.
        content: { "application/json": { schema: schemaRef(completeUploadBodySchema), examples: completeUploadExamples } },
      },
      responses: {
        201: jsonResponse("Upload completed", completedUploadResponseSchema, assetUploadResultExamples),
        400: jsonError("Invalid request body, rejected parts (`invalid_parts`), or invalid gzip data. Invalid gzip data ends the upload."),
        404: jsonError("Upload session not found, the caller may not complete it, or the file has not arrived"),
        409: jsonError("Version session: the asset's first upload is still being verified (`code: upload_under_verification`; complete again later), or that verification has stopped (`code: verification_stopped`)"),
        422: jsonError("The uploaded bytes do not match the declared SHA-256, or there are more of them than the declared size. No asset or version was created"),
        413: jsonError("The request body is too large, or the upload exceeds a storage quota. The session stays open, so completing it again works once space is freed."),
      },
    }),
    param(idParamSchema),
    async (c) => {
    const sessions = c.get("uploadSessions");
    const writes = c.get("writes");
    const storage = c.get("storage");
    const presignedUrls = c.get("presignedUrls");
    const ttlSeconds = c.get("ttlSeconds");
    const baseUrl = c.get("baseUrl");
    const { id } = c.req.valid("param");

    const session = await sessions.find(id);
    if (!session) return completedUpload(c, id);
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

    const access = await authorizeAssetUpload(c, session);
    if (!access) return nothingToComplete(c);
    const { project } = access;

    // A completed upload has no more parts to validate, even while its session is still readable.
    const parts = async () => {
      const body = await completionParts(c);
      if (body instanceof Response) throw new HTTPException(400, { res: body });
      return body.parts;
    };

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
      return nothingToComplete(c);
    }

    const { created, ...upload } = result;
    return created ? c.json(toUploadResponse(upload), 201) : replayAsset(c, upload);
  });
}
