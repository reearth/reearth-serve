import { notFoundResponse } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, jsonBody } from "../../request";
import type { AppEnv } from "../../types";
import { toVersionResponse } from "../response";
import { getAssetMetadata, updateVersion } from "../usecase";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { versionResponseSchema, versionParamSchema, updateVersionBodySchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerUpdateVersionRoute(app: Hono<AppEnv>) {
  app.patch("/:id/versions/:versionId",
    describeRoute({
      tags: ["Versions"],
      summary: "Update version metadata",
      description: "Send an object to replace userMeta, null to clear it, or omit it to leave it unchanged.",
      responses: {
        200: jsonResponse("Updated version", versionResponseSchema),
        404: jsonError("Not found"),
      },
    }),
    param(versionParamSchema),
    jsonBody(updateVersionBodySchema),
    async (c) => {
      const metadata = c.get("metadata");
      const versions = c.get("versions");
      const { id, versionId } = c.req.valid("param");

      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "update_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const body = c.req.valid("json");
      const updated = await updateVersion(versions, id, versionId, body);
      if (!updated) {
        return notFoundResponse(c, "version_not_found");
      }

      return c.json({ version: toVersionResponse(updated) });
    },
  );
}
