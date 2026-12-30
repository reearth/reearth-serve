import { Hono } from "hono";
import { expect, test } from "vitest";
import type { AppEnv } from "../types";
import type { Member, Workspace } from "../../shared/api";
import { meRoutes } from "./handler";

test("lists the caller's workspaces in the order of their memberships, each with the caller's role", async () => {
  const memberships: Member[] = [
    { workspaceId: "w2", userId: "me", role: "viewer" },
    { workspaceId: "deleted", userId: "me", role: "owner" },
    { workspaceId: "w1", userId: "me", role: "owner" },
  ];
  const stored: Workspace[] = [{ id: "w1", name: "One" }, { id: "w2", name: "Two" }];
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("user", { id: "me", sub: "idp|me" });
    c.set("tenancy", {
      workspaces: { find: async () => null, findMany: async (ids) => stored.filter((ws) => ids.includes(ws.id)) },
      members: { find: async () => null, list: async () => ({ members: [] }), listForCaller: async () => memberships },
      authorizer: { check: async () => false },
      admin: null,
    });
    await next();
  });
  app.route("/me", meRoutes);

  const { workspaces } = await (await app.request("/me")).json() as { workspaces: unknown };
  expect(workspaces).toEqual([{ id: "w2", name: "Two", role: "viewer" }, { id: "w1", name: "One", role: "owner" }]);
});
