import { notFoundResponse, problem } from "../../errors";
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, query } from "../../request";
import type { AppEnv } from "../../types";
import { listMembers } from "../../member/usecase";
import { accessCtx, authorizeWorkspace, deniedResponse } from "../../auth/access";
import { memberListQuerySchema, memberListResponseSchema, idParamSchema } from "../../../shared/openapi";
import { jsonError, jsonResponse } from "../../openapi";

export function registerListMembersRoute(app: Hono<AppEnv>) {
  app.get("/:id/members",
    describeRoute({
      tags: ["Workspaces"],
      summary: "List workspace members",
      description: "Local members are ordered by joining time, oldest first, then by ascending user ID. The default and maximum page size is 200. " +
        "An external directory returns all members at once without a cursor, regardless of limit. A valid cursor then returns an empty page.",
      responses: {
        200: jsonResponse("Member list", memberListResponseSchema),
        401: jsonError("Authentication required"),
        404: jsonError("Workspace not found"),
      },
    }),
    async (c, next) => {
      const user = c.get("user");
      if (!user) return problem(c, "authentication_required", "Authentication required");
      if (user.clientId) return notFoundResponse(c, "workspace_not_found");
      await next();
    },
    param(idParamSchema),
    query(memberListQuerySchema),
    async (c) => {
      const { id: workspaceId } = c.req.valid("param");
      const access = await authorizeWorkspace(accessCtx(c), workspaceId, "read");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found" });

      return c.json(await listMembers(c.get("tenancy").members, workspaceId, c.req.valid("query")));
    },
  );
}
