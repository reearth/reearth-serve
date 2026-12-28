import { invalidField, notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, jsonBody } from "../../request";
import type { AppEnv } from "../../types";
import { toAssetResponse } from "../response";
import { canActivate, getAssetMetadata, updateAsset, setAssetAccess, checkSpaChange, checkExpiryChange, enrichAssetWithVersion } from "../usecase";
import type { SetAccessInput } from "../usecase/set-access";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { assetResponseSchema, idParamSchema, updateAssetBodySchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerUpdateAssetRoute(app: Hono<AppEnv>) {
  app.patch("/:id",
    describeRoute({
      tags: ["Assets"],
      summary: "Update asset metadata",
      description:
        "Update mutable asset fields: description, userMeta, activeVersionId, expiresAt, " +
        "the access mode (ADR-013 B7, ADR-014) and the SPA fallback (ADR-013 C1). " +
        "`{\"access\":\"password\",\"password\":\"<your-password>\"}` protects " +
        "a site (archive) asset in a project with a shared password; `{\"access\":\"restricted\"}` " +
        "limits any project asset to project members who send their OIDC bearer; " +
        "`{\"access\":\"public\"}` removes either. Setting or " +
        "changing the password invalidates every outstanding auth cookie. `{\"spa\":true}` makes " +
        "an extensionless miss inside the archive serve its root `index.html` with status 200. " +
        "Omit a field to keep it. Send null to clear description, userMeta or expiresAt. An empty string and an empty object remain values. " +
        "Each version, including version 0, keeps its own `userMeta` when you clear the asset's copy, so send `{\"userMeta\":null}` to `PATCH /api/v1/assets/{id}/versions/{versionId}` to clear that version's copy. " +
        "`expiresAt` takes a positive whole number of Unix milliseconds or null for never. A PATCH cannot extend or remove the deadline of an asset without a project.",
      responses: {
        200: jsonResponse("Updated asset", assetResponseSchema),
        400: jsonError("Invalid JSON (`invalid_json`) or fields (`invalid_request`), or the change requires an archive (`asset_not_archive`) or a project (`asset_without_project`)"),
        404: jsonError("Asset or version not found"),
        501: jsonError("Password protection is not configured (`password_protection_unavailable`)"),
      },
    }),
    param(idParamSchema),
    jsonBody(updateAssetBodySchema),
    async (c) => {
      const metadata = c.get("metadata");
      const versions = c.get("versions");
      const { id } = c.req.valid("param");

      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "update_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const existing = access.value;

      const { expiresAt, ...fields } = c.req.valid("json");
      const body = { ...fields, expiresAt: expiresAt === null ? 0 : expiresAt };

      // Every check comes before the first write, which is that of the access mode.
      if (body.spa !== undefined) {
        const check = checkSpaChange(existing, body.spa);
        if (!check.ok) return problem(c, check.code, check.detail);
      }
      if (body.expiresAt !== undefined) {
        const check = checkExpiryChange(existing, body.expiresAt);
        if (!check.ok) return problem(c, check.code, check.detail);
      }

      if (body.access !== undefined) {
        let input: SetAccessInput;
        if (body.access !== "password") input = { access: body.access };
        else if (body.password !== undefined) input = { access: "password", password: body.password };
        else return invalidField(c, "password", "access \"password\" requires a password");
        if (!(await canActivate(versions, id, body.activeVersionId))) return notFoundResponse(c, "version_not_found");
        const result = await setAssetAccess(metadata, existing, input, {
          signingSecret: c.get("signingSecret"),
        });
        if (!result.ok) return problem(c, result.code, result.detail);
      }

      const result = await updateAsset(metadata, versions, id, body);
      if (result && !result.ok) return problem(c, result.code, result.detail);
      const updated = result && await enrichAssetWithVersion(versions, id);
      if (!updated) return notFoundResponse(c, "asset_not_found");
      return c.json({ asset: toAssetResponse(updated) });
    },
  );
}
