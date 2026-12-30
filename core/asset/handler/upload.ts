import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import type { AppEnv } from "../../types";
import { toUploadResponse } from "../response";
import { uploadAsset } from "../usecase";
import { ProjectGone } from "../repository";
import { blobContext, denyAnonymousUpload, parseDirectUploadHeaders, resolveUploadProject } from "./shared";
import { usageScopes } from "../usecase/shared";
import { assetUploadResultExamples } from "../../openapi-examples";
import { uploadResultResponseSchema } from "../../../shared/openapi";
import { BLOB_UNAVAILABLE_MESSAGE } from "../../blob/usecase";
import { uploadErrorResponse } from "./errors";
import { contentEncodingHeaderParam, contentLengthHeaderParam, contentSha256HeaderParam, filenameHeaderParam, jsonError, jsonResponse, originalSizeHeaderParam, projectIdHeaderParam, skipExtractionHeaderParam, startedSessionHeaders, uploadCapacityDescription } from "../../openapi";

export function registerUploadRoute(app: Hono<AppEnv>) {
  app.post("/",
    describeRoute({
      tags: ["Assets"],
      summary: "Upload a file (direct streaming)",
      description: "Stream the file in the request body. Send its percent-encoded UTF-8 name in X-Filename.",
      parameters: [
        filenameHeaderParam,
        contentLengthHeaderParam,
        contentEncodingHeaderParam,
        originalSizeHeaderParam,
        skipExtractionHeaderParam,
        contentSha256HeaderParam,
        projectIdHeaderParam,
      ],
      requestBody: {
        required: true,
        description: "Raw file bytes. The Content-Type is stored as the asset's content type, lowercased with only its charset parameter kept; a missing value, or one that is not exactly one media type, is stored as application/octet-stream.",
        content: { "*/*": { schema: { type: "string", format: "binary" } } },
      },
      responses: {
        201: { ...jsonResponse("Upload result", uploadResultResponseSchema, assetUploadResultExamples), headers: startedSessionHeaders },
        400: jsonError("Invalid headers or body (`invalid_request`), missing X-Project-Id (`project_required`), wrong body length (`content_length_mismatch`), or invalid gzip data (`not_gzip`)"),
        401: jsonError("Anonymous upload disabled, or invalid token / session ID"),
        404: jsonError("Project not found"),
        409: jsonError(`${BLOB_UNAVAILABLE_MESSAGE} (\`code: blob_unavailable\`)`),
        413: jsonError(uploadCapacityDescription),
        422: jsonError("Declared SHA-256 does not match the uploaded bytes; nothing was stored"),
      },
    }),
    async (c) => {
    const denied = denyAnonymousUpload(c);
    if (denied) return denied;

    const writes = c.get("writes");
    const storage = c.get("storage");
    const ttlSeconds = c.get("ttlSeconds");
    const baseUrl = c.get("baseUrl");

    const parsed = parseDirectUploadHeaders(c);
    if (parsed instanceof Response) return parsed;
    const { filename, size, sha256, body } = parsed;

    const contentType = c.req.header("Content-Type");
    const contentEncoding = c.req.header("Content-Encoding") || undefined;
    const originalSizeHeader = c.req.header("X-Original-Size");
    const originalSize = originalSizeHeader ? parseInt(originalSizeHeader, 10) : undefined;
    const skipExtraction = c.req.header("X-Skip-Extraction") === "true";

    const extractionQueue = c.get("extractionQueue");
    const thumbnailQueue = c.get("thumbnailQueue");

    const projectResult = await resolveUploadProject(c);
    if (!projectResult.ok) {
      return problem(c, projectResult.code, projectResult.detail);
    }
    const { project } = projectResult;
    const sessionId = await c.get("startSession")();

    const scopes = usageScopes(project);
    await c.get("storageUsage").admit(scopes, size);

    try {
      const result = await uploadAsset(
        writes,
        storage,
        { name: filename, type: contentType, body, size, contentEncoding, originalSize, sha256 },
        ttlSeconds,
        baseUrl,
        { sessionId, projectId: project?.id ?? null, extractionQueue, thumbnailQueue, skipExtraction, usageScopes: scopes, siteHostSuffix: c.get("siteHostSuffix"), archives: c.get("archives"), archiveSettings: c.get("archiveSettings"), access: "unset", blob: blobContext(c, project, sessionId, sha256) },
      );

      return c.json(toUploadResponse(result), 201);
    } catch (e) {
      if (e instanceof ProjectGone) return notFoundResponse(c, "project_not_found");
      const known = uploadErrorResponse(e);
      if (known) return problem(c, known.code, known.detail);
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("exceeds storage capacity")) {
        return problem(c, "storage_capacity_exceeded", "Upload exceeds storage capacity");
      }
      // "declared Content-Length" is what a FileStorage adapter says when the
      // body does not match the header; "FixedLengthStream" is R2's own
      // wording, kept so the Cloudflare path keeps returning 400 as before.
      if (
        msg.includes("declared Content-Length") ||
        msg.includes("exceeds") ||
        msg.includes("FixedLengthStream")
      ) {
        return problem(c, "content_length_mismatch", "Request body does not match the declared Content-Length");
      }
      throw e;
    }
  });
}
