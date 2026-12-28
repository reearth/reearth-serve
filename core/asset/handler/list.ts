import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { validator as zValidator } from "hono-openapi";
import type { AppEnv } from "../../types";
import { toAssetResponse } from "../response";
import { accessCtx, authorizeProject, authorizeWorkspace, deniedResponse, ownerIdOf } from "../../auth/access";
import { assetListResponseSchema, scopedListQuerySchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerListRoute(app: Hono<AppEnv>) {
  app.get("/",
    describeRoute({
      tags: ["Assets"],
      summary: "List assets",
      description: "Anonymous callers see their own session's demo assets. Authenticated callers see assets in projects they have access to; narrow with ?projectId or ?workspaceId.",
      responses: {
        200: jsonResponse("Asset list", assetListResponseSchema),
        404: jsonError("Scope not accessible"),
      },
    }),
    zValidator("query", scopedListQuerySchema),
    async (c) => {
      const metadata = c.get("metadata");
      const sessionId = c.get("sessionId");
      const user = c.get("user");
      const { limit: limitStr, cursor, workspaceId, projectId } = c.req.valid("query");
      const limit = Math.min(parseInt(limitStr || "20", 10), 100);

      if (!user) {
        if (!sessionId) return c.json({ assets: [], cursor: undefined });
        const result = await metadata.list({ limit, cursor, scope: { kind: "session", sessionId } });
        return c.json({ assets: result.items.map(toAssetResponse), cursor: result.cursor });
      }

      if (projectId) {
        const access = await authorizeProject(accessCtx(c), projectId, "read_asset");
        if (!access.ok) return deniedResponse(c, access, { notFound: "Project not found" });
        const result = await metadata.list({ limit, cursor, scope: { kind: "project", projectId } });
        return c.json({ assets: result.items.map(toAssetResponse), cursor: result.cursor });
      }

      if (workspaceId) {
        const access = await authorizeWorkspace(accessCtx(c), workspaceId, "read");
        if (!access.ok) return deniedResponse(c, access, { notFound: "Workspace not found" });
        const result = await metadata.list({ limit, cursor, scope: { kind: "workspace", workspaceId } });
        return c.json({ assets: result.items.map(toAssetResponse), cursor: result.cursor });
      }

      const workspaceIds = (await c.get("tenancy").members.listForCaller()).map((m) => m.workspaceId);
      const result = await metadata.list({ limit, cursor, scope: { kind: "visible", workspaceIds, ownerId: ownerIdOf(user) } });
      return c.json({ assets: result.items.map(toAssetResponse), cursor: result.cursor });
    },
  );
}
