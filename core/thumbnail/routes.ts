import { notFoundResponse, problem } from "../errors";
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../request";
import { denyAnonymousUpload } from "../asset/handler/shared";
import type { AssetMetadata, AssetVersion } from "../asset/model";
import { accessCtx, authorizeAsset, deniedResponse } from "../auth/access";
import { jsonError, jsonResponse } from "../openapi";
import type { AppEnv } from "../types";
import { idParamSchema, thumbnailRequestResponseSchema, versionParamSchema } from "../../shared/openapi";
import { regenerateThumbnails } from "./regenerate";

const responses = (subject: "asset" | "version", notFound: string) => ({
  202: jsonResponse(`Queued. When it is done, \`thumbnails.generatedAt\` on the ${subject === "asset" ? "current version, or on an asset without versions," : subject} is at least \`requestedAt\``, thumbnailRequestResponseSchema),
  401: jsonError(`The caller is anonymous, and this server takes no anonymous uploads, so no new thumbnails for the ${subject} either`),
  404: jsonError(notFound),
  409: jsonError(`The ${subject}'s source file is missing from storage`),
  422: jsonError(`The ${subject} gets no thumbnails: not a JPEG, PNG, WebP or GIF, an archive, stored compressed, or too large`),
  429: {
    ...jsonError(`The ${subject} was requested less than five minutes ago, or the project or session too often this hour`),
    headers: { "Retry-After": { description: "Seconds until a request is accepted again", schema: { type: "string" as const } } },
  },
  501: jsonError(`This server cannot generate thumbnails, or not for this ${subject}'s image`),
  503: jsonError(`The queue did not accept the ${subject}, or the authorization service is unavailable`),
});

export function registerThumbnailRoutes(app: Hono<AppEnv>) {
  app.post("/:id/thumbnails",
    describeRoute({
      tags: ["Assets"],
      summary: "Generate thumbnails again",
      description: "For the active version, or the latest when none is set. The marker is then on that version, or on the asset when it has none. Overwrites the thumbnails that exist.",
      responses: responses("asset", "Asset not found"),
    }),
    param(idParamSchema),
    async (c) => {
      const asset = await authorized(c, c.req.valid("param").id);
      if (asset instanceof Response) return asset;
      return respond(c, asset, (await c.get("versions").findCurrent(asset.id))?.version ?? null);
    },
  );

  app.post("/:id/versions/:versionId/thumbnails",
    describeRoute({
      tags: ["Versions"],
      summary: "Generate a version's thumbnails again",
      description: "Overwrites the thumbnails that exist.",
      responses: responses("version", "Asset or version not found"),
    }),
    param(versionParamSchema),
    async (c) => {
      const { id, versionId } = c.req.valid("param");
      const asset = await authorized(c, id);
      if (asset instanceof Response) return asset;
      const version = await c.get("versions").find(versionId);
      if (version?.assetId !== asset.id) return notFoundResponse(c, "version_not_found");
      return respond(c, asset, version);
    },
  );
}

async function authorized(c: Context<AppEnv>, id: string): Promise<AssetMetadata | Response> {
  const denied = denyAnonymousUpload(c);
  if (denied) return denied;
  const access = await authorizeAsset(accessCtx(c), await c.get("metadata").find(id), "update_asset");
  return access.ok ? access.value : deniedResponse(c, access, { notFound: "asset_not_found" });
}

async function respond(c: Context<AppEnv>, asset: AssetMetadata, version: AssetVersion | null): Promise<Response> {
  const result = await regenerateThumbnails({
    storage: c.get("storage"),
    thumbnailQueue: c.get("thumbnailQueue"),
    thumbnails: c.get("thumbnails"),
    requestLimits: c.get("requestLimits"),
  }, asset, version);
  if (result.ok) return c.json({ assetId: asset.id, ...(version && { versionId: version.id }), requestedAt: result.requestedAt }, 202);
  if (result.code === "rate_limited") c.header("Retry-After", String(result.retryAfterSeconds));
  return problem(c, result.code, result.detail);
}
