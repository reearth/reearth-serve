// Deleting a workspace through the real app, on the SQL stores.
import { expect, test } from "vitest";
import { siteFixture, USER } from "../../adapters/memory/site-fixture";
import { createApp } from "../../core/app";
import type { MemberStore } from "../../core/member/repository";
import type { Deps } from "../../core/types";
import { buildNodeRuntime } from "./deps";

const WORKSPACE = "ws-doomed";
const OWNER = { workspaceId: WORKSPACE, userId: USER, role: "owner" as const, createdAt: 0, updatedAt: 0 };

async function setup() {
  const site = await siteFixture();
  const { deps: nodeDeps } = buildNodeRuntime({ SIGNING_SECRET: "x".repeat(32) });
  const { scope } = await nodeDeps.tenancy.enter(null);
  const { workspaces } = scope.admin!;
  const { members } = scope;
  const deps: Deps = { ...nodeDeps, auth: site.deps.auth };
  await workspaces.create({ id: WORKSPACE, name: "W", createdAt: 0, updatedAt: 0 }, USER);
  await scope.admin!.members.insert({ ...OWNER, userId: "u2" }, OWNER);
  const call = async (method: string, path: string, body?: unknown, to = deps) =>
    createApp(to).fetch(new Request(`https://example.test/api/v1${path}`, {
      method, headers: { ...site.auth, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    }));
  const createProject = (workspaceId?: string, to = deps) => call("POST", "/projects", { name: "P", workspaceId }, to);
  const deleteWorkspace = () => call("DELETE", `/workspaces/${WORKSPACE}`);
  const projects = () => deps.projects.list({ kind: "workspace", workspaceId: WORKSPACE });
  return { deps, workspaces, members, createProject, deleteWorkspace, projects };
}

test("a workspace with a project is not deleted and keeps its members", async () => {
  const f = await setup();
  expect((await f.createProject(WORKSPACE)).status).toBe(201);
  const refused = await f.deleteWorkspace();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "Workspace still has projects" });
  expect(await f.workspaces.find(WORKSPACE)).not.toBeNull();
  expect(await f.members.list(WORKSPACE)).toHaveLength(2);
});

test("a workspace without projects is deleted with its members", async () => {
  const f = await setup();
  expect((await f.deleteWorkspace()).status).toBe(204);
  expect(await f.workspaces.find(WORKSPACE)).toBeNull();
  expect(await f.members.list(WORKSPACE)).toEqual([]);
  expect((await f.deleteWorkspace()).status).toBe(404);
});

test("a project created while its workspace is being deleted keeps the workspace", async () => {
  const f = await setup();
  let created: number | null = null;
  const createOnce = async () => { created ??= (await f.createProject(WORKSPACE)).status; };
  const list = f.deps.projects.list.bind(f.deps.projects);
  f.deps.projects.list = async (scope) => {
    const found = await list(scope);
    await createOnce();
    return found;
  };
  const deleteRows = f.workspaces.delete.bind(f.workspaces);
  f.workspaces.delete = async (id) => {
    await createOnce();
    return deleteRows(id);
  };
  const res = await f.deleteWorkspace();
  expect(created).toBe(201);
  expect(res.status).toBe(409);
  expect(await f.members.list(WORKSPACE)).toHaveLength(2);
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
  expect(await res.json()).toEqual({ error: "Workspace not found" });
  expect(await f.projects()).toEqual([]);
});

test("a project without a workspace, or in a workspace an external directory owns, needs no workspace row", async () => {
  const f = await setup();
  expect((await f.createProject()).status).toBe(201);
  await f.workspaces.delete(WORKSPACE);
  const members: MemberStore = { find: async () => OWNER, list: async () => [OWNER], listForCaller: async () => [OWNER] };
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
