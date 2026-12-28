import { problem } from "../errors";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import type { AppEnv } from "../types";
import { meResponseSchema } from "../../shared/openapi";
import { jsonError, jsonResponse } from "../openapi";

export const meRoutes = new Hono<AppEnv>();

meRoutes.get("/",
  describeRoute({
    tags: ["Auth"],
    summary: "Get current user info",
    responses: {
      200: jsonResponse("User info and workspaces", meResponseSchema),
      401: jsonError("Authentication required"),
    },
  }),
  async (c) => {
    const user = c.get("user");
    if (!user) {
      return problem(c, "authentication_required", "Authentication required");
    }

    const { members, workspaces: store } = c.get("tenancy");
    const memberships = await members.listForCaller();
    const found = new Map((await store.findMany(memberships.map((m) => m.workspaceId))).map((ws) => [ws.id, ws]));
    const workspaces = memberships.flatMap(({ workspaceId, role }) => {
      const ws = found.get(workspaceId);
      return ws ? [{ ...ws, role }] : [];
    });

    return c.json({
      user: { sub: user.sub, email: user.email?.address, name: user.name },
      workspaces,
    });
  },
);
