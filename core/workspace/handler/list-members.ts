import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param } from "../../request";
import type { AppEnv } from "../../types";
import { listMembers } from "../../member/usecase";
import { accessCtx, authorizeWorkspace, deniedResponse } from "../../auth/access";
import { memberListResponseSchema, idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerListMembersRoute(app: Hono<AppEnv>) {
  app.get("/:id/members",
    describeRoute({
      tags: ["Workspaces"],
      summary: "List workspace members",
      responses: {
        200: jsonResponse("Member list", memberListResponseSchema),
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

      const { id: workspaceId } = c.req.valid("param");
      const access = await authorizeWorkspace(accessCtx(c), workspaceId, "read");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found" });

      const list = await listMembers(c.get("tenancy").members, workspaceId);
      return c.json({ members: list });
    },
  );
}
