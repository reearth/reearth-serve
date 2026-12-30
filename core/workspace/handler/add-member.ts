import { problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, jsonBody } from "../../request";
import type { AppEnv } from "../../types";
import { accessCtx, authorizeWorkspace, deniedResponse } from "../../auth/access";
import { canManageRole } from "../../auth/permissions";
import { addMember } from "../../member/usecase";
import { requireTenancyAdmin } from "../../tenancy/middleware";
import {
  memberResponseSchema, idParamSchema, addMemberBodySchema,
} from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerAddMemberRoute(app: Hono<AppEnv>) {
  app.post("/:id/members",
    describeRoute({
      tags: ["Workspaces"],
      summary: "Add member to workspace",
      responses: {
        201: jsonResponse("Member added", memberResponseSchema),
        400: jsonError("Bad request"),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Workspace not found"),
        405: jsonError("Members are managed by an external directory, or the caller is a service client"),
        409: jsonError("Conflict"),
      },
    }),
    param(idParamSchema),
    jsonBody(addMemberBodySchema),
    async (c) => {
      const admin = requireTenancyAdmin(c, "GET, HEAD");
      if (admin instanceof Response) return admin;

      const user = c.get("user");
      if (!user) {
        return problem(c, "authentication_required", "Authentication required");
      }

      const members = admin.members;
      const { id: workspaceId } = c.req.valid("param");

      const access = await authorizeWorkspace(accessCtx(c), workspaceId, "manage_members");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found", forbiddenAs: 403 });
      const self = access.value;

      const body = c.req.valid("json");
      if (!canManageRole(self.role, body.role)) {
        return problem(c, "permission_denied", "Forbidden");
      }

      const member = await addMember(members, self, body.userId, body.role);
      if (member === "already_exists") return problem(c, "member_exists", "Member already exists");
      if (member === "changed") return problem(c, "concurrent_change", "The membership changed meanwhile. Try again.");
      return c.json({ member }, 201);
    },
  );
}
