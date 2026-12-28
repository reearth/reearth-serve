import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { toVersionResponse } from "../response";
import { getAssetMetadata, uploadVersion } from "../usecase";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { blobContext, denyAnonymousUpload, parseDirectUploadHeaders } from "./shared";
import { usageScopes } from "../usecase/shared";
import { versionUploadResultResponseSchema, idParamSchema } from "../../../shared/openapi";
import { uploadErrorResponse } from "./errors";
import { waitingOrStopped } from "../../integrity/verification";
import { contentEncodingHeaderParam, contentLengthHeaderParam, contentSha256HeaderParam, filenameHeaderParam, jsonError, jsonResponse, originalSizeHeaderParam, skipExtractionHeaderParam } from "../../openapi";

export function registerUploadVersionRoute(app: Hono<AppEnv>) {
  app.post("/:id",
    describeRoute({
      tags: ["Versions"],
      summary: "Upload new version to existing asset",
      description: "Upload a new version via streaming body. Same headers as asset upload.",
      parameters: [
        filenameHeaderParam,
        contentLengthHeaderParam,
        contentEncodingHeaderParam,
        originalSizeHeaderParam,
        skipExtractionHeaderParam,
        contentSha256HeaderParam,
      ],
      requestBody: {
        required: true,
        description: "Raw file bytes. The Content-Type is stored as the asset's content type, lowercased with only its charset parameter kept; a missing value, or one that is not exactly one media type, is stored as application/octet-stream.",
        content: { "*/*": { schema: { type: "string", format: "binary" } } },
      },
      responses: {
        201: jsonResponse("Version created", versionUploadResultResponseSchema),
        400: jsonError("Invalid headers or body (`invalid_request`) or invalid gzip data (`not_gzip`)"),
        401: jsonError("Anonymous upload disabled, or invalid token / session ID"),
        404: jsonError("Asset not found"),
        413: jsonError("Upload exceeds storage capacity (`storage_capacity_exceeded`) or a storage quota (`storage_quota_exceeded`)"),
        409: jsonError("The asset's first upload is still being verified against its declared SHA-256 (`code: upload_under_verification`) or that verification ran out of retries (`code: verification_stopped`; retry the job the message names), or a concurrent change on the server kept the upload from being stored (`code: blob_unavailable`; upload again)"),
        422: jsonError("Declared SHA-256 does not match the uploaded bytes; nothing was stored"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      const denied = denyAnonymousUpload(c);
      if (denied) return denied;

      const metadata = c.get("metadata");
      const writes = c.get("writes");
      const storage = c.get("storage");
      const baseUrl = c.get("baseUrl");
      const { id } = c.req.valid("param");

      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "create_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const parsed = parseDirectUploadHeaders(c);
      if (parsed instanceof Response) return parsed;
      const { filename, size, sha256, body } = parsed;

      const contentEncoding = c.req.header("Content-Encoding") || undefined;
      const originalSizeHeader = c.req.header("X-Original-Size");
      const originalSize = originalSizeHeader ? parseInt(originalSizeHeader, 10) : undefined;
      const skipExtraction = c.req.header("X-Skip-Extraction") === "true";
      const extractionQueue = c.get("extractionQueue");
      const thumbnailQueue = c.get("thumbnailQueue");

      const scopes = usageScopes(access.project);
      await c.get("storageUsage").admit(scopes, size);

      const result = await uploadVersion(
        metadata, writes, storage, id,
        { name: filename, type: c.req.header("Content-Type"), body, size, contentEncoding, originalSize, sha256 },
        baseUrl,
        { extractionQueue, thumbnailQueue, skipExtraction, usageScopes: scopes, siteHostSuffix: c.get("siteHostSuffix"), archives: c.get("archives"), archiveSettings: c.get("archiveSettings"), blob: blobContext(c, access.project, asset.sessionId, sha256) },
      ).catch(async (error: unknown) => {
        const e = await waitingOrStopped(c.get("jobs"), error);
        const known = uploadErrorResponse(e);
        if (known) return known;
        if (e instanceof Error && e.message.includes("exceeds storage capacity")) return "over-capacity" as const;
        throw e;
      });
      if (typeof result === "object" && result && "code" in result) return problem(c, result.code, result.detail);
      if (result === "over-capacity") {
        return problem(c, "storage_capacity_exceeded", "Upload exceeds storage capacity");
      }

      if (!result) {
        return notFoundResponse(c, "asset_not_found");
      }

      return c.json(
        { version: toVersionResponse(result.version), url: result.url, ...(result.siteUrl && { siteUrl: result.siteUrl }) },
        201,
      );
    },
  );
}
