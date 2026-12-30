import { invalidField, problem } from "../../errors";
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, jsonBody } from "../../request";
import type { AppEnv } from "../../types";
import { createUploadSession, getAssetMetadata } from "../usecase";
import { gzippedByClient } from "../compression";
import { UploadUnderVerificationError } from "../integrity";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { waitingOrStopped } from "../../integrity/verification";
import { uploadErrorResponse } from "./errors";
import { createUploadSessionExamples, uploadSessionExamples } from "../../openapi-examples";
import { denyAnonymousUpload, resolveUploadProject, uploadScope } from "./shared";
import { usageScopes } from "../usecase/shared";
import {
  uploadSessionResponseSchema, createUploadSessionBodySchema, idParamSchema,
} from "../../../shared/openapi";
import type { Project } from "../../project/model";
import type { CreateUploadSessionBody } from "../../../shared/api";
import { jsonError, jsonResponse, projectIdHeaderParam, schemaRef, startedSessionHeaders } from "../../openapi";

const HASH_REQUIRED = "sha256 is required for an upload in one part. Without it, send the file in the request body instead";

/**
 * A single PUT's URL outlives the completion. A store that checks the body
 * against the signed hash keeps its holder from replacing the bytes afterwards;
 * a multipart upload is over once completed.
 */
function lacksHash(file: CreateUploadSessionBody): boolean {
  return !file.sha256 && (file.partCount ?? 1) === 1;
}

/** Before any URL is signed. The reservation asks again and holds the room. A file the client gzips is stored smaller than declared, so only a full scope refuses it. Returns what `admitSession` does. */
async function admitDeclared(
  c: Context<AppEnv>, project: Project | null,
  file: Parameters<typeof gzippedByClient>[0],
): Promise<number | null> {
  return c.get("storageUsage").admitSession(usageScopes(project), gzippedByClient(file) ? 1 : file.size);
}

export function registerCreateUploadSessionRoute(app: Hono<AppEnv>) {
  app.post("/uploads",
    jsonBody(createUploadSessionBodySchema),
    // After the validator on purpose: hono-openapi merges route docs in
    // middleware order, so the validator's generated requestBody would
    // otherwise replace the examples below. describeRoute only calls next().
    describeRoute({
      tags: ["Assets"],
      summary: "Create upload session with presigned URL",
      description: "Step 1 of a presigned upload. Without `partCount` (or with 1) the response is a single presigned PUT URL; with `partCount` > 1 it is one URL per part (multipart). On the single PUT, send exactly the returned `headers`: the URL is signed for them, and the `Content-Type` among them is the normalized form of the requested `contentType`, which can differ from what was sent. An optional `contentEncoding` states the encoding the client will upload (`gzip`: it gzips the file itself; `identity`: as is); the server stores exactly that and the response's `contentEncoding` echoes it. Omitted, the server decides by file name and size and says so in the response. `sha256` declares the hash of the bytes to be stored (after gzip when the response says `contentEncoding: gzip`; a client that declares a hash should state `contentEncoding`, because the hash of the plain bytes does not fit when the server decides for gzip, and the client then has to start another session). A single PUT requires it: it is signed into the URL, the client must send every header in the response's `headers` (including `x-amz-checksum-sha256`), and a store that checks it rejects a body that does not match. The URL is also signed for `If-None-Match: *`, so a store that evaluates it accepts one write only. If the answer to a PUT is lost, send it again; a 412 then means that the object is already there, so go on to the completion. It checks the stored object against the declared hash where the store reports one, or with storage by hash on. On multipart it is optional, and the store does not check it. There, with storage by hash on (`BLOB_STORAGE_ENABLED`, off by default), it is recorded and the asset stays `integrity: pending` until a job has verified it; with it off, the hash is not checked and the asset has neither `sha256` nor `integrity`. Every session issues upload URLs and expects the whole file, whatever the workspace already stores; the key the URLs name never depends on it. When the response has `contentEncoding: \"gzip\"`, upload gzip data: completing refuses anything else. `size` is the size of the file before compression, and completing refuses a file that is larger. Upload the bytes straight to storage, then call `POST /api/v1/assets/uploads/{id}/complete`.",
      parameters: [projectIdHeaderParam],
      requestBody: {
        required: true,
        content: { "application/json": { schema: schemaRef(createUploadSessionBodySchema), examples: createUploadSessionExamples } },
      },
      responses: {
        201: { ...jsonResponse("Upload session created", uploadSessionResponseSchema, uploadSessionExamples), headers: startedSessionHeaders },
        400: jsonError("Invalid JSON (`invalid_json`), invalid fields including a missing single PUT hash (`invalid_request`), or missing X-Project-Id (`project_required`)"),
        401: jsonError("Anonymous upload disabled, or invalid token / session ID"),
        404: jsonError("Project not found"),
        413: jsonError("The request body is too large, or the declared size exceeds a storage quota"),
        501: jsonError("Presigned uploads not available (`presigned_uploads_unavailable`)"),
      },
    }),
    async (c) => {
      const denied = denyAnonymousUpload(c);
      if (denied) return denied;

      const presignedUrls = c.get("presignedUrls");
      if (!presignedUrls) {
        return problem(c, "presigned_uploads_unavailable", "Presigned uploads are unavailable. Use POST /api/v1/assets for direct upload.");
      }

      const body = c.req.valid("json");
      if (lacksHash(body)) return invalidField(c, "sha256", HASH_REQUIRED, "invalid_type");

      const sessions = c.get("uploadSessions");
      const ttlSeconds = c.get("ttlSeconds");

      const projectResult = await resolveUploadProject(c);
      if (!projectResult.ok) {
        return problem(c, projectResult.code, projectResult.detail);
      }

      const { project } = projectResult;
      const room = await admitDeclared(c, project, body);

      const sessionId = await c.get("startSession")();
      const result = await createUploadSession(sessions, presignedUrls, {
        filename: body.filename,
        contentType: body.contentType,
        size: body.size,
        partCount: body.partCount,
        sha256: body.sha256,
        contentEncoding: body.contentEncoding,
      }, ttlSeconds, {
        sessionId, projectId: project?.id ?? null, blobScope: uploadScope(c, project, sessionId, body.sha256), blobRefs: c.get("blobRefs"),
        usageScopes: usageScopes(project), room, ...(body.skipExtraction && { skipExtraction: true }),
      });
      return c.json(result, 201);
    },
  );
}

export function registerCreateVersionUploadSessionRoute(app: Hono<AppEnv>) {
  app.post("/:id/uploads",
    param(idParamSchema),
    jsonBody(createUploadSessionBodySchema),
    // After the validators, as above.
    describeRoute({
      tags: ["Versions"],
      summary: "Create upload session for a new version of an asset",
      description: "The presigned counterpart of `POST /api/v1/assets/{id}`, for files too large for a request body. The body, the response and the upload itself are those of `POST /api/v1/assets/uploads`; finish with `POST /api/v1/assets/uploads/{uploadId}/complete`, which adds a version to this asset instead of creating an asset. The caller needs the same permission on the asset at both steps. `uploadId` becomes the version's ID. Sessions of one asset are independent and may overlap; the version number is assigned at completion, in the order the completions arrive.",
      requestBody: {
        required: true,
        content: { "application/json": { schema: schemaRef(createUploadSessionBodySchema), examples: createUploadSessionExamples } },
      },
      responses: {
        201: jsonResponse("Upload session for a new version created", uploadSessionResponseSchema, uploadSessionExamples),
        400: jsonError("Invalid JSON (`invalid_json`) or invalid fields including a missing single PUT hash (`invalid_request`)"),
        401: jsonError("Anonymous upload disabled, or invalid token / session ID"),
        404: jsonError("Asset not found"),
        409: jsonError("The asset's first upload is still being verified against its declared SHA-256 (`code: upload_under_verification`), or that verification has stopped (`code: verification_stopped`)"),
        413: jsonError("The request body is too large, or a version of the declared size exceeds a storage quota"),
        501: jsonError("Presigned uploads not available (`presigned_uploads_unavailable`); upload the version with `POST /api/v1/assets/{id}`"),
      },
    }),
    async (c) => {
      const denied = denyAnonymousUpload(c);
      if (denied) return denied;

      const { id } = c.req.valid("param");
      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(c.get("metadata"), id), "create_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const presignedUrls = c.get("presignedUrls");
      if (!presignedUrls) {
        return problem(c, "presigned_uploads_unavailable", "Presigned uploads are unavailable. Use POST /api/v1/assets/{id} for direct upload.");
      }
      if (asset.integrity === "pending" && asset.sha256) {
        const known = uploadErrorResponse(await waitingOrStopped(c.get("jobs"), new UploadUnderVerificationError(asset.id)))!;
        return problem(c, known.code, known.detail);
      }

      const { skipExtraction, ...file } = c.req.valid("json");
      if (lacksHash(file)) return invalidField(c, "sha256", HASH_REQUIRED, "invalid_type");
      const room = await admitDeclared(c, access.project, file);
      const result = await createUploadSession(c.get("uploadSessions"), presignedUrls, file, c.get("ttlSeconds"), {
        assetId: asset.id, sessionId: asset.sessionId, projectId: asset.projectId, skipExtraction, blobRefs: c.get("blobRefs"),
        usageScopes: usageScopes(access.project), room,
      });
      return c.json(result, 201);
    },
  );
}
