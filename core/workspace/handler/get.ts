import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { getWorkspace } from "../usecase";
import { accessCtx, authorizeWorkspace, deniedResponse } from "../../auth/access";
import { workspaceDetailResponseSchema, idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";
import { workspaceUsageScope } from "../../usage/scope";

export function registerGetRoute(app: Hono<AppEnv>) {
  app.get("/:id",
    describeRoute({
      tags: ["Workspaces"],
      summary: "Get workspace",
      responses: {
        200: jsonResponse("Workspace details", workspaceDetailResponseSchema),
        401: jsonError("Authentication required"),
        404: jsonError("Workspace not found"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      const user = c.get("user");
      if (!user) {
        return problem(c, "authentication_required", "Authentication required");
      }

      if (user.clientId) return notFoundResponse(c, "workspace_not_found");

      const { id } = c.req.valid("param");
      const access = await authorizeWorkspace(accessCtx(c), id, "read");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found" });

      const [workspace, storageUsage] = await Promise.all([
        getWorkspace(c.get("tenancy").workspaces, id),
        c.get("storageUsage").get(workspaceUsageScope(id)),
      ]);
      if (!workspace) {
        return notFoundResponse(c, "workspace_not_found");
      }

      return c.json({ workspace: { ...workspace, storageUsage } });
    },
  );
}
