import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, jsonBody } from "../../request";
import type { AppEnv } from "../../types";
import { accessCtx, authorizeWorkspace, deniedResponse } from "../../auth/access";
import { canManageRole } from "../../auth/permissions";
import { requireTenancyAdmin } from "../../tenancy/middleware";
import {
  memberResponseSchema, workspaceMemberParamSchema, updateMemberBodySchema,
} from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerUpdateMemberRoleRoute(app: Hono<AppEnv>) {
  app.patch("/:id/members/:userId",
    describeRoute({
      tags: ["Workspaces"],
      summary: "Update member role",
      responses: {
        200: jsonResponse("Member updated", memberResponseSchema),
        400: jsonError("Bad request"),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Workspace or member not found"),
        405: jsonError("Members are managed by an external directory, or the caller is a service client"),
        409: jsonError("The last owner must remain, or the membership changed meanwhile"),
      },
    }),
    param(workspaceMemberParamSchema),
    jsonBody(updateMemberBodySchema),
    async (c) => {
      const admin = requireTenancyAdmin(c, "");
      if (admin instanceof Response) return admin;

      const user = c.get("user");
      if (!user) {
        return problem(c, "authentication_required", "Authentication required");
      }

      const members = admin.members;
      const { id: workspaceId, userId: targetUserId } = c.req.valid("param");

      const access = await authorizeWorkspace(accessCtx(c), workspaceId, "manage_members");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found", forbiddenAs: 403 });
      const self = access.value;

      const body = c.req.valid("json");
      const target = await members.find(workspaceId, targetUserId);
      if (!target) {
        return notFoundResponse(c, "member_not_found");
      }
      if (!canManageRole(self.role, target.role) || !canManageRole(self.role, body.role)) {
        return problem(c, "permission_denied", "Forbidden");
      }

      const result = await members.updateRole(target, body.role, self);
      if (result === "not_found") return notFoundResponse(c, "member_not_found");
      if (result === "last_owner") return problem(c, "last_owner", "Cannot demote the last owner");
      if (result === "changed") return problem(c, "membership_changed", "The membership changed meanwhile. Try again.");
      return c.json({ member: result });
    },
  );
}
