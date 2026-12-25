import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { validator as zValidator } from "hono-openapi";
import type { AppEnv } from "../../types";
import type { UploadPart } from "../model";
import { toUploadResponse } from "../response";
import { completeUploadSession } from "../usecase";
import { accessCtx, authorizeProject } from "../../auth/access";
import { usageScopes } from "./shared";
import { assetUploadResultExamples, completeUploadExamples } from "../../openapi-examples";
import { completeUploadBodySchema, uploadResultResponseSchema, idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse, schemaRef } from "../../openapi";
import { uploadErrorResponse } from "./errors";


export function registerCompleteUploadSessionRoute(app: Hono<AppEnv>) {
  app.post("/uploads/:id/complete",
    describeRoute({
      tags: ["Assets"],
      summary: "Complete upload session",
      description: "Confirm upload and create asset. For multipart uploads, send parts with ETags in JSON body.",
      requestBody: {
        required: false,
        description: "Only read when Content-Type is application/json. Required for multipart sessions.",
        // This route reads its body only when there is one (no validator), so it points at the
        // named component directly; core/openapi.ts emits it from the registry.
        content: { "application/json": { schema: schemaRef(completeUploadBodySchema), examples: completeUploadExamples } },
      },
      responses: {
        201: jsonResponse("Upload completed", uploadResultResponseSchema, assetUploadResultExamples),
        400: jsonError("The body is not valid, or the uploaded content is labelled gzip but is not gzip data. Such an upload is discarded"),
        404: jsonError("Upload session not found"),
        422: jsonError("The uploaded bytes do not match the declared SHA-256, or there are more of them than the declared size; nothing was stored"),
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

    // Re-verify that the completer still has access to the project the session
    // was created for. createUploadSession stamped the projectId after a
    // membership check; revisiting here closes the window where access could
    // have been revoked before completion.
    const session = await sessions.find(id);
    if (!session) {
      return c.json({ error: "Upload session not found or file not yet uploaded" }, 404);
    }
    if (session.projectId) {
      const access = await authorizeProject(accessCtx(c), session.projectId, "create_asset");
      if (!access.ok) {
        return c.json({ error: "Upload session not found or file not yet uploaded" }, 404);
      }
    }

    // For multipart uploads, client sends parts with ETags
    let parts: UploadPart[] | undefined;
    const contentType = c.req.header("Content-Type") || "";
    if (contentType.includes("application/json")) {
      const body = completeUploadBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) {
        return c.json({ error: "The body must be JSON with `parts`, each with a `partNumber` and an `etag`" }, 400);
      }
      parts = body.data.parts ?? undefined;
    }

    const sessionId = c.get("sessionId");
    const extractionQueue = c.get("extractionQueue");
    const thumbnailQueue = c.get("thumbnailQueue");
    // Resolved up front so the counters ride along in the asset's batch.
    const scopes = await usageScopes(c, session.projectId);
    let result;
    try {
      result = await completeUploadSession(sessions, writes, c.get("metadata"), storage, presignedUrls, id, ttlSeconds, baseUrl, parts, { sessionId, extractionQueue, verificationQueue: c.get("verificationQueue"), thumbnailQueue, usageScopes: scopes, siteHostSuffix: c.get("siteHostSuffix"), archives: c.get("archives"), archiveSettings: c.get("archiveSettings"), blobRefs: c.get("blobRefs"), blobStorage: c.get("blobStorageEnabled") });
    } catch (e) {
      const known = uploadErrorResponse(e);
      if (known) return c.json(known.body, known.status);
      throw e;
    }
    if (!result) {
      return c.json({ error: "Upload session not found or file not yet uploaded" }, 404);
    }

    return c.json(toUploadResponse(result), 201);
  });
}
