import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { validator as zValidator } from "hono-openapi";
import type { AppEnv } from "../../types";
import { createUploadSession, getAssetMetadata } from "../usecase";
import { UploadUnderVerificationError } from "../integrity";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { waitingOrStopped } from "../../integrity/verification";
import { uploadErrorResponse } from "./errors";
import { createUploadSessionExamples, uploadSessionExamples } from "../../openapi-examples";
import { denyAnonymousUpload, resolveUploadProject, uploadScope } from "./shared";
import {
  uploadSessionResponseSchema, createUploadSessionBodySchema, idParamSchema,
} from "../../../shared/openapi";
import { jsonError, jsonResponse, projectIdHeaderParam, schemaRef } from "../../openapi";

export function registerCreateUploadSessionRoute(app: Hono<AppEnv>) {
  app.post("/uploads",
    zValidator("json", createUploadSessionBodySchema),
    // After the validator on purpose: hono-openapi merges route docs in
    // middleware order, so the validator's generated requestBody would
    // otherwise replace the examples below. describeRoute only calls next().
    describeRoute({
      tags: ["Assets"],
      summary: "Create upload session with presigned URL",
      description: "Step 1 of a presigned upload. Without `partCount` (or with 1) the response is a single presigned PUT URL; with `partCount` > 1 it is one URL per part (multipart). On the single PUT, send exactly the returned `headers`: the URL is signed for them, and the `Content-Type` among them is the normalized form of the requested `contentType`, which can differ from what was sent. An optional `contentEncoding` states the encoding the client will upload (`gzip`: it gzips the file itself; `identity`: as is); the server stores exactly that and the response's `contentEncoding` echoes it. Omitted, the server decides by file name and size and says so in the response. An optional `sha256` declares the hash of the bytes to be stored (after gzip when the response says `contentEncoding: gzip`; a client that declares a hash should state `contentEncoding` so it never has to predict the server): on a single PUT it is signed into the URL, the client must send every header in the response's `headers` (including `x-amz-checksum-sha256`), and the store rejects a body that does not match; the store does not check it on multipart. There, with storage by hash on (`BLOB_STORAGE_ENABLED`, off by default), it is recorded and the asset stays `integrity: pending` until a job has verified it; with it off, the hash is not checked and the asset has neither `sha256` nor `integrity`. Every session issues upload URLs and expects the whole file, whatever the workspace already stores; the key the URLs name never depends on it. When the response has `contentEncoding: \"gzip\"`, upload gzip data: completing refuses anything else. `size` is the size of the file before compression, and completing refuses a file that is larger. Upload the bytes straight to storage, then call `POST /api/v1/assets/uploads/{id}/complete`.",
      parameters: [projectIdHeaderParam],
      requestBody: {
        required: true,
        content: { "application/json": { schema: schemaRef(createUploadSessionBodySchema), examples: createUploadSessionExamples } },
      },
      responses: {
        201: jsonResponse("Upload session created", uploadSessionResponseSchema, uploadSessionExamples),
        400: jsonError("Bad request (invalid body, or X-Project-Id missing for an authenticated caller)"),
        401: jsonError("Anonymous upload disabled, or invalid token / session ID"),
        404: jsonError("Project not found"),
        501: jsonError("Presigned uploads not available"),
      },
    }),
    async (c) => {
      const denied = denyAnonymousUpload(c);
      if (denied) return denied;

      const presignedUrls = c.get("presignedUrls");
      if (!presignedUrls) {
        return c.json({ error: "Presigned URL uploads not available. Use POST /api/v1/assets for direct upload." }, 501);
      }

      const body = c.req.valid("json");

      const sessions = c.get("uploadSessions");
      const ttlSeconds = c.get("ttlSeconds");

      const projectResult = await resolveUploadProject(c);
      if (!projectResult.ok) {
        return c.json({ error: projectResult.error }, projectResult.status);
      }

      const sessionId = await c.get("startSession")();
      const blobScope = await uploadScope(c, projectResult.projectId, sessionId, body.sha256);
      const result = await createUploadSession(sessions, presignedUrls, {
        filename: body.filename,
        contentType: body.contentType,
        size: body.size,
        partCount: body.partCount,
        sha256: body.sha256,
        contentEncoding: body.contentEncoding,
      }, ttlSeconds, {
        sessionId, projectId: projectResult.projectId, blobScope, blobRefs: c.get("blobRefs"),
        ...(body.skipExtraction && { skipExtraction: true }),
      });
      return c.json(result, 201);
    },
  );
}

export function registerCreateVersionUploadSessionRoute(app: Hono<AppEnv>) {
  app.post("/:id/uploads",
    zValidator("param", idParamSchema),
    zValidator("json", createUploadSessionBodySchema),
    // After the validators, as above.
    describeRoute({
      tags: ["Versions"],
      summary: "Create upload session for a new version of an asset",
      description: "The presigned counterpart of `POST /api/v1/assets/{id}`, for files too large for a request body. The body, the response and the upload itself are those of `POST /api/v1/assets/uploads`; finish with `POST /api/v1/assets/uploads/{uploadId}/complete`, which adds a version to this asset instead of creating an asset. The caller needs the same permission on the asset at both steps. `uploadId` becomes the version's ID. Without `partCount` greater than 1, `sha256` is required. Sessions of one asset are independent and may overlap; the version number is assigned at completion, in the order the completions arrive.",
      requestBody: {
        required: true,
        content: { "application/json": { schema: schemaRef(createUploadSessionBodySchema), examples: createUploadSessionExamples } },
      },
      responses: {
        201: jsonResponse("Upload session for a new version created", uploadSessionResponseSchema, uploadSessionExamples),
        400: jsonError("Bad request (invalid body, or no `sha256` for a single PUT)"),
        401: jsonError("Anonymous upload disabled, or invalid token / session ID"),
        404: jsonError("Asset not found"),
        409: jsonError("The asset's first upload is still being verified against its declared SHA-256 (`code: upload_under_verification`), or that verification has stopped (`code: verification_stopped`)"),
        501: jsonError("Presigned uploads not available; upload the version with `POST /api/v1/assets/{id}`"),
      },
    }),
    async (c) => {
      const denied = denyAnonymousUpload(c);
      if (denied) return denied;

      const { id } = c.req.valid("param");
      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(c.get("metadata"), id), "create_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "Asset not found" });
      const asset = access.value;

      const presignedUrls = c.get("presignedUrls");
      if (!presignedUrls) {
        return c.json({ error: "Presigned URL uploads not available. Use POST /api/v1/assets/{id} for direct upload." }, 501);
      }
      if (asset.integrity === "pending" && asset.sha256) {
        const known = uploadErrorResponse(await waitingOrStopped(c.get("jobs"), new UploadUnderVerificationError(asset.id)))!;
        return c.json(known.body, known.status);
      }

      const { skipExtraction, ...file } = c.req.valid("json");
      // A single PUT's URL outlives the completion. A store that checks the
      // body against the signed hash keeps its holder from replacing a version
      // that is served as unchanging; a multipart upload is over once completed.
      if (!file.sha256 && (file.partCount ?? 1) === 1) {
        return c.json({ error: "sha256 is required for a version uploaded in one part" }, 400);
      }
      const result = await createUploadSession(c.get("uploadSessions"), presignedUrls, file, c.get("ttlSeconds"), {
        assetId: asset.id, sessionId: asset.sessionId, projectId: asset.projectId, skipExtraction, blobRefs: c.get("blobRefs"),
      });
      return c.json(result, 201);
    },
  );
}
