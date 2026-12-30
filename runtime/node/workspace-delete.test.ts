// Deleting a workspace through the real app, on the SQL stores.
import { expect, test } from "vitest";
import { siteFixture, token, USER } from "../../adapters/memory/site-fixture";
import { createSqliteClient, DOMAIN_MIGRATIONS, NODE_MIGRATIONS } from "../../adapters/memory/sqlite-node";
import { createApp } from "../../core/app";
import { withDetail } from "../../core/errors.testing";
import type { MemberStore } from "../../core/member/repository";
import type { Deps } from "../../core/types";
import { workspaceUsageScope } from "../../core/usage/scope";
import type { Role } from "../../shared/api";
import { buildNodeRuntime } from "./deps";

const WORKSPACE = "ws-doomed";
const NEIGHBOR = "ws-neighbor";
const GONE = { workspace: null, members: [], usage: null };
const OWNER = { workspaceId: WORKSPACE, userId: USER, role: "owner" as const, createdAt: 0, updatedAt: 0 };

async function setup() {
  const site = await siteFixture();
  const sql = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
  const { deps: nodeDeps } = buildNodeRuntime({ SIGNING_SECRET: "x".repeat(32) }, sql);
  const { scope } = await nodeDeps.tenancy.enter(null);
  const { workspaces } = scope.admin!;
  const { members } = scope;
  const usage = nodeDeps.storageUsage;
  const deps: Deps = { ...nodeDeps, auth: site.deps.auth };
  for (const id of [WORKSPACE, NEIGHBOR]) {
    await workspaces.create({ id, name: "W", createdAt: 0, updatedAt: 0 }, USER);
    await usage.increment(workspaceUsageScope(id), 10, 1);
  }
  await scope.admin!.members.insert({ ...OWNER, userId: "u2" }, OWNER);
  const call = async (method: string, path: string, body?: unknown, { to = deps, user = USER } = {}) =>
    createApp(to).fetch(new Request(`https://example.test/api/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${await token(user)}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }));
  const createProject = (workspaceId?: string, to = deps) => call("POST", "/projects", { name: "P", workspaceId }, { to });
  const deleteWorkspace = (user = USER) => call("DELETE", `/workspaces/${WORKSPACE}`, undefined, { user });
  /** `by` changes the role of `user`, or removes them when there is no role. */
  const changeMember = async (by: string, user: string, role?: Role) => {
    const res = await call(role ? "PATCH" : "DELETE", `/workspaces/${WORKSPACE}/members/${user}`, role && { role }, { user: by });
    expect(res.ok).toBe(true);
  };
  const addMember = async (userId: string) => {
    expect((await call("POST", `/workspaces/${WORKSPACE}/members`, { userId, role: "editor" })).status).toBe(201);
  };
  const projects = () => deps.projects.list({ kind: "workspace", workspaceId: WORKSPACE }, { limit: 1 });
  const stored = async (id = WORKSPACE) => ({
    workspace: await scope.workspaces.find(id), members: (await members.list(id, { limit: 200 })).members, usage: await usage.get(workspaceUsageScope(id)),
  });
  /** Runs `step` right before the write of the next deletion. */
  const beforeNextWrite = (step: () => Promise<unknown>) => {
    const write = sql.batch.bind(sql);
    sql.batch = async (statements) => {
      sql.batch = write;
      await step();
      return write(statements);
    };
  };
  return { sql, deps, workspaces, call, createProject, deleteWorkspace, changeMember, addMember, projects, stored, beforeNextWrite };
}

type World = Awaited<ReturnType<typeof setup>>;

test("a workspace with a project is not deleted and keeps its members", async () => {
  const f = await setup();
  expect((await f.createProject(WORKSPACE)).status).toBe(201);
  const before = await f.stored();
  const refused = await f.deleteWorkspace();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual(withDetail("Workspace still has projects", 409, "workspace_not_empty"));
  expect(await f.stored()).toEqual(before);
});

test.each<[string, (f: World) => Promise<unknown>]>([
  ["when nothing else changes", async () => {}],
  ["when the caller lost the role and has it again", async (f) => {
    await f.changeMember("u2", USER, "viewer");
    await f.changeMember("u2", USER, "owner");
  }],
  ["when another owner is demoted", (f) => f.changeMember(USER, "u2", "viewer")],
  ["when a member was just added", (f) => f.addMember("u3")],
])("a workspace without projects is deleted with its members and usage %s", async (_, step) => {
  const f = await setup();
  await f.createProject(NEIGHBOR);
  const neighbor = await f.stored(NEIGHBOR);
  f.beforeNextWrite(() => step(f));
  expect((await f.deleteWorkspace()).status).toBe(204);
  expect(await f.stored()).toEqual(GONE);
  expect(await f.stored(NEIGHBOR)).toEqual(neighbor);
  expect((await f.deleteWorkspace()).status).toBe(404);
});

test.each<[string, (f: World) => Promise<unknown>]>([
  ["was demoted", (f) => f.changeMember("u2", USER, "admin")],
  ["was removed", (f) => f.changeMember("u2", USER)],
])("an owner who %s does not delete the workspace, and another owner still can", async (_, loseRole) => {
  for (const withProject of [false, true]) {
    const f = await setup();
    let left: unknown;
    f.beforeNextWrite(async () => {
      if (withProject) await f.createProject(WORKSPACE);
      await loseRole(f);
      left = await f.stored();
    });
    const res = await f.deleteWorkspace();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(withDetail("The membership changed meanwhile. Try again.", 409, "concurrent_change"));
    expect(await f.stored()).toEqual(left);
    expect((await f.deleteWorkspace("u2")).status).toBe(withProject ? 409 : 204);
  }
});

test("of two deletions at the same time one answers 404", async () => {
  const f = await setup();
  f.beforeNextWrite(async () => expect((await f.deleteWorkspace("u2")).status).toBe(204));
  const res = await f.deleteWorkspace();
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual(withDetail("Workspace not found"));
  expect(await f.stored()).toEqual(GONE);
});

test.each([
  ["with a project", true],
  ["without a project", false],
])("members and usage %s stay as they are when their workspace does not exist", async (_, withProject) => {
  const f = await setup();
  const { project } = await (await f.createProject(WORKSPACE)).json() as { project: { id: string } };
  if (!withProject) expect((await f.call("DELETE", `/projects/${project.id}`)).status).toBe(204);
  await f.sql.execute("DELETE FROM workspaces WHERE id = ?1", [WORKSPACE]);
  const before = [await f.stored(), await f.projects()];
  const res = await f.deleteWorkspace();
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual(withDetail("Workspace not found"));
  expect([await f.stored(), await f.projects()]).toEqual(before);
  if (withProject) {
    expect((await f.call("GET", `/projects/${project.id}`)).status).toBe(200);
    expect((await f.call("DELETE", `/projects/${project.id}`)).status).toBe(204);
  }
});

test("a project created while its workspace is being deleted keeps the workspace", async () => {
  const f = await setup();
  const before = await f.stored();
  f.beforeNextWrite(async () => expect((await f.createProject(WORKSPACE)).status).toBe(201));
  const res = await f.deleteWorkspace();
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual(withDetail("Workspace still has projects", 409, "workspace_not_empty"));
  expect(await f.stored()).toEqual(before);
});

test("a project created after its workspace is deleted answers 404 and is not written", async () => {
  const f = await setup();
  const save = f.deps.projects.save.bind(f.deps.projects);
  let deleted: number | null = null;
  f.deps.projects.save = async (...args) => {
    deleted = (await f.deleteWorkspace()).status;
    return save(...args);
  };
  const res = await f.createProject(WORKSPACE);
  expect(deleted).toBe(204);
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual(withDetail("Workspace not found"));
  expect(await f.projects()).toEqual([]);
});

test("a project without a workspace, or in a workspace an external directory owns, needs no workspace row", async () => {
  const f = await setup();
  expect((await f.createProject()).status).toBe(201);
  await f.workspaces.delete(WORKSPACE, OWNER);
  const members: MemberStore = { find: async () => OWNER, list: async () => ({ members: [OWNER] }), listForCaller: async () => [OWNER] };
  const external: Deps = {
    ...f.deps,
    tenancy: {
      enter: async (caller) => {
        const entered = await f.deps.tenancy.enter(caller);
        return { ...entered, scope: { ...entered.scope, members, admin: null } };
      },
    },
  };
  expect((await f.createProject(WORKSPACE, external)).status).toBe(201);
});
