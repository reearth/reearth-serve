import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { accessCtx, authorizeWorkspace, deniedResponse } from "../../auth/access";
import { requireTenancyAdmin } from "../../tenancy/middleware";
import { idParamSchema } from "../../../shared/openapi";
import { jsonError } from "../../openapi";

export function registerDeleteRoute(app: Hono<AppEnv>) {
  app.delete("/:id",
    describeRoute({
      tags: ["Workspaces"],
      summary: "Delete workspace",
      responses: {
        204: { description: "Workspace deleted" },
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Workspace not found"),
        405: jsonError("Workspaces are managed by an external directory, or the caller is a service client"),
        409: jsonError("Workspace still has projects, or the membership changed meanwhile"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      const admin = requireTenancyAdmin(c, "GET, HEAD");
      if (admin instanceof Response) return admin;

      const user = c.get("user");
      if (!user) {
        return problem(c, "authentication_required", "Authentication required");
      }

      const { id } = c.req.valid("param");
      const access = await authorizeWorkspace(accessCtx(c), id, "delete");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found", forbiddenAs: 403 });

      const result = await admin.workspaces.delete(id, access.value);
      if (result === "not_found") {
        return notFoundResponse(c, "workspace_not_found");
      }
      if (result === "changed") {
        return problem(c, "membership_changed", "The membership changed meanwhile. Try again.");
      }
      if (result === "has_projects") {
        return problem(c, "workspace_not_empty", "Workspace still has projects");
      }

      return c.body(null, 204);
    },
  );
}
