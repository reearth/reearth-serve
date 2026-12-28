import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { getAssetMetadata, deleteVersion } from "../usecase";
import type { AssetVersion } from "../model";
import { LastVersionError, OriginalInUseError } from "../repository";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { versionParamSchema } from "../../../shared/openapi";
import { jsonError } from "../../openapi";
import { usageScopes } from "../usecase/shared";

export function registerDeleteVersionRoute(app: Hono<AppEnv>) {
  app.delete("/:id/versions/:versionId",
    describeRoute({
      tags: ["Versions"],
      summary: "Delete a specific version",
      description: "Version 0 is the asset's first upload. Deleting the last later version makes the asset serve it again. The last usable version cannot be deleted; to withdraw files for good, delete the asset. A version does not count as usable while its declared SHA-256 is still being verified.",
      responses: {
        204: { description: "Version deleted" },
        404: jsonError("Not found"),
        409: jsonError("No other version can take its place yet (`last_usable_version`), or extraction of the first upload is queued or running (`extraction_in_progress`)"),
      },
    }),
    param(versionParamSchema),
    async (c) => {
      const metadata = c.get("metadata");
      const versions = c.get("versions");
      const { id, versionId } = c.req.valid("param");

      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "delete_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const storage = c.get("storage");
      const pendingCleanup = c.get("pendingCleanup");
      // The usage counters move in the same write as the row (ADR-004,
      // ADR-012 §3), by the version's own size whether or not its bytes are a
      // blob other rows share (ADR-017 §4).
      let deleted: AssetVersion | null;
      try {
        deleted = await deleteVersion(versions, c.get("writes"), id, versionId, { storage, pendingCleanup, usageScopes: usageScopes(access.project) });
      } catch (e) {
        if (e instanceof LastVersionError) {
          return problem(c, "last_usable_version", "Another usable version must remain. To withdraw the files for good, delete the asset.");
        }
        if (e instanceof OriginalInUseError) return problem(c, "extraction_in_progress", "Extraction of the first upload is queued or running.");
        throw e;
      }
      if (!deleted) {
        return notFoundResponse(c, "version_not_found");
      }

      return c.body(null, 204);
    },
  );
}
