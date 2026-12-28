import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, jsonBody } from "../../request";
import type { AppEnv } from "../../types";
import { toAssetResponse } from "../response";
import { getAssetMetadata, updateAsset, enrichAssetWithVersion } from "../usecase";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { assetResponseSchema, idParamSchema, setActiveVersionBodySchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerSetActiveVersionRoute(app: Hono<AppEnv>) {
  app.put("/:id/active-version",
    describeRoute({
      tags: ["Versions"],
      summary: "Set active version",
      description: "Set the active version for an asset. Pass { versionId: null } to reset to latest.",
      responses: {
        200: jsonResponse("Asset with the new active version", assetResponseSchema),
        404: jsonError("Not found"),
      },
    }),
    param(idParamSchema),
    jsonBody(setActiveVersionBodySchema),
    async (c) => {
      const metadata = c.get("metadata");
      const versions = c.get("versions");
      const { id } = c.req.valid("param");

      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "update_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });

      const { versionId } = c.req.valid("json");
      const result = await updateAsset(metadata, versions, id, { activeVersionId: versionId });
      if (result && "code" in result) return problem(c, result.code, result.detail);
      const updated = result?.ok ? await enrichAssetWithVersion(versions, id) : null;
      if (!updated) {
        return notFoundResponse(c, "asset_not_found");
      }
      return c.json({ asset: toAssetResponse(updated) });
    },
  );
}
