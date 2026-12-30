import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, query } from "../../request";
import type { AppEnv } from "../../types";
import { toVersionResponse } from "../response";
import { getAssetMetadata, listVersions } from "../usecase";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { versionListResponseSchema, idParamSchema, paginationQuerySchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerListVersionsRoute(app: Hono<AppEnv>) {
  app.get("/:id/versions",
    describeRoute({
      tags: ["Versions"],
      summary: "List versions of an asset",
      responses: {
        200: jsonResponse("Version list", versionListResponseSchema),
        404: jsonError("Asset not found"),
      },
    }),
    param(idParamSchema),
    query(paginationQuerySchema),
    async (c) => {
      const metadata = c.get("metadata");
      const versions = c.get("versions");
      const { id } = c.req.valid("param");
      const page = c.req.valid("query");

      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "read_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });

      const result = await listVersions(versions, id, page);
      return c.json({ versions: result.items.map(toVersionResponse), cursor: result.cursor });
    },
  );
}
