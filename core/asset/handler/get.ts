import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { toAssetResponse } from "../response";
import { enrichAssetWithVersion } from "../usecase";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { assetResponseSchema, idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerGetRoute(app: Hono<AppEnv>) {
  app.get("/:id",
    describeRoute({
      tags: ["Assets"],
      summary: "Get asset metadata",
      responses: {
        200: jsonResponse("Asset metadata", assetResponseSchema),
        404: jsonError("Asset not found"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      const versions = c.get("versions");
      const { id } = c.req.valid("param");

      const access = await authorizeAsset(accessCtx(c), await enrichAssetWithVersion(versions, id), "read_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      return c.json({ asset: toAssetResponse(asset) });
    },
  );
}
