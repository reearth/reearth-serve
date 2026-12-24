import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { validator as zValidator } from "hono-openapi";
import type { AppEnv } from "../../types";
import { getAssetMetadata, deleteVersion } from "../usecase";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { versionParamSchema } from "../../../shared/openapi";
import { jsonError } from "../../openapi";
import { usageScopes } from "./shared";

export function registerDeleteVersionRoute(app: Hono<AppEnv>) {
  app.delete("/:id/versions/:versionId",
    describeRoute({
      tags: ["Versions"],
      summary: "Delete a specific version",
      description: "Deleting the only version makes the asset serve its first upload again. To withdraw files for good, delete the asset.",
      responses: {
        204: { description: "Version deleted" },
        404: jsonError("Not found"),
      },
    }),
    zValidator("param", versionParamSchema),
    async (c) => {
      const metadata = c.get("metadata");
      const versions = c.get("versions");
      const { id, versionId } = c.req.valid("param");

      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "delete_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "Asset not found" });
      const asset = access.value;

      const storage = c.get("storage");
      const pendingCleanup = c.get("pendingCleanup");
      const deleted = await deleteVersion(versions, metadata, id, versionId, { storage, pendingCleanup });
      if (!deleted) {
        return c.json({ error: "Version not found" }, 404);
      }

      const storageUsage = c.get("storageUsage");
      for (const scope of await usageScopes(c, asset.projectId)) {
        await storageUsage.decrement(scope, deleted.size, 0);
      }

      return c.body(null, 204);
    },
  );
}
