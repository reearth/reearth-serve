import { notFoundResponse } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { toVersionResponse } from "../response";
import { getAssetMetadata, getVersion } from "../usecase";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { versionResponseSchema, versionParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerGetVersionRoute(app: Hono<AppEnv>) {
  app.get("/:id/versions/:versionId",
    describeRoute({
      tags: ["Versions"],
      summary: "Get version metadata",
      responses: {
        200: jsonResponse("Version metadata", versionResponseSchema),
        404: jsonError("Not found"),
      },
    }),
    param(versionParamSchema),
    async (c) => {
      const metadata = c.get("metadata");
      const versions = c.get("versions");
      const { id, versionId } = c.req.valid("param");

      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "read_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const version = await getVersion(versions, versionId);
      if (!version || version.assetId !== id) {
        return notFoundResponse(c, "version_not_found");
      }

      return c.json({ version: toVersionResponse(version) });
    },
  );
}
