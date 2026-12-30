import { withDetail } from "../core/errors.testing";
import { describe, test, expect } from "vitest";
import { BASE, MOCK_OIDC, createProjectForAuth, signToken, uploadFileWithAuth } from "./helpers";

// Auto-detect if mock OIDC server is reachable (only available in local dev via e2e.sh).
// Auth tests that require token signing are skipped when mock OIDC is unavailable,
// since production uses a real IdP and mock-signed tokens would be rejected.
let mockOidcAvailable = false;
try {
  const res = await fetch(`${MOCK_OIDC}/.well-known/openid-configuration`);
  mockOidcAvailable = res.ok;
} catch {
  // not reachable
}

describe("authentication", { skip: !mockOidcAvailable }, () => {
  test("health endpoint works without auth", async () => {
    const res = await fetch(`${BASE}/api/v1/health`);
    expect(res.status).toBe(200);
    // The upload gate is surfaced here so the CLI can fail fast with a login
    // hint before uploading (731a4ce). The e2e servers run with it enabled.
    expect(await res.json()).toEqual({ ok: true, anonymousUploadEnabled: true });
  });

  test("valid token → authenticated request succeeds", async () => {
    const token = await signToken({ sub: "user-1", email: "alice@example.com", name: "Alice" });
    const projectId = await createProjectForAuth(token, "auth-upload-test");
    const content = new TextEncoder().encode('{"hello":"world"}');
    const { status, body } = await uploadFileWithAuth(content, "test.json", "application/json", token, projectId);
    expect(status).toBe(201);
    expect(body.asset?.id).toBeDefined();
    expect(body.asset?.projectId).toBe(projectId);
  });

  test("authenticated upload without X-Project-Id → 400", async () => {
    const token = await signToken({ sub: "user-1" });
    const content = new TextEncoder().encode('{"x":1}');
    const { status } = await uploadFileWithAuth(content, "no-project.json", "application/json", token);
    expect(status).toBe(400);
  });

  test("authenticated upload with non-member X-Project-Id → 404", async () => {
    const ownerToken = await signToken({ sub: "owner-user" });
    const otherToken = await signToken({ sub: "other-user" });
    const projectId = await createProjectForAuth(ownerToken, "owner-project");

    const content = new TextEncoder().encode('{"x":1}');
    const { status } = await uploadFileWithAuth(content, "steal.json", "application/json", otherToken, projectId);
    expect(status).toBe(404);
  });

  test("expired token → 401", async () => {
    const token = await signToken({ expiresIn: "-1s" });
    const res = await fetch(`${BASE}/api/v1/assets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Filename": "test.json",
        "Authorization": `Bearer ${token}`,
      },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  test("garbage token → 401", async () => {
    const res = await fetch(`${BASE}/api/v1/assets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Filename": "test.json",
        "Authorization": "Bearer not-a-real-jwt",
      },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  test("invalid Authorization format → 401", async () => {
    const res = await fetch(`${BASE}/api/v1/assets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Filename": "test.json",
        "Authorization": "Basic abc123",
      },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  test("no token → demo mode (request proceeds)", async () => {
    const content = new TextEncoder().encode('{"demo":"mode"}');
    const res = await fetch(`${BASE}/api/v1/assets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(content.byteLength),
        "X-Filename": "demo.json",
      },
      body: content,
    });
    // Demo mode upload should work (201)
    expect(res.status).toBe(201);
  });

  test("wrong audience → 401", async () => {
    const token = await signToken({ audience: "wrong-audience" });
    const res = await fetch(`${BASE}/api/v1/assets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Filename": "test.json",
        "Authorization": `Bearer ${token}`,
      },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });
});

describe("a program that SERVICE_CLIENTS lists", { skip: !mockOidcAvailable }, () => {
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  test("signs in as itself, reaches no other workspace and creates none", async () => {
    const program = await signToken({ sub: "e2e-program@clients", azp: "e2e-program" });
    expect(await call(program, "GET", "/me")).toEqual({ status: 200, body: { user: { sub: "e2e-program@clients" }, workspaces: [] } });
    expect(await call(program, "GET", "/projects?workspaceId=e2e-workspace")).toEqual({ status: 200, body: { projects: [] } });
    expect((await call(program, "POST", "/workspaces", { name: "W" })).status).toBe(405);
    const projectId = await createProjectForAuth(await signToken({ sub: "owner-user" }), "not-the-programs");
    expect((await call(program, "GET", `/projects/${projectId}`)).status).toBe(404);
  });

  test("a person's token from the same client is refused", async () => {
    expect((await call(await signToken({ sub: "owner-user", azp: "e2e-program" }), "GET", "/me")).status).toBe(401);
  });
});

describe("project API (requires auth)", { skip: !mockOidcAvailable }, () => {
  test("list projects without auth → 401", async () => {
    const res = await fetch(`${BASE}/api/v1/projects`);
    expect(res.status).toBe(401);
  });

  test("create project without auth → 401", async () => {
    const res = await fetch(`${BASE}/api/v1/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "test-project" }),
    });
    expect(res.status).toBe(401);
  });

  test("project CRUD with valid token", async () => {
    const token = await signToken({ sub: "proj-user-1" });
    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    };

    // Create
    const createRes = await fetch(`${BASE}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "My E2E Project" }),
    });
    expect(createRes.status).toBe(201);
    const { project } = await createRes.json() as { project: { id: string; name: string; ownerId: string } };
    expect(project.name).toBe("My E2E Project");
    expect(project.ownerId).toBe("proj-user-1");

    // Get
    const getRes = await fetch(`${BASE}/api/v1/projects/${project.id}`, { headers });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json() as { project: { id: string; name: string } };
    expect(getBody.project.id).toBe(project.id);

    // List
    const listRes = await fetch(`${BASE}/api/v1/projects`, { headers });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { projects: { id: string }[] };
    expect(listBody.projects.some((p) => p.id === project.id)).toBe(true);

    // Delete
    const delRes = await fetch(`${BASE}/api/v1/projects/${project.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(204);

    // Verify deleted
    const afterDel = await fetch(`${BASE}/api/v1/projects/${project.id}`, { headers });
    expect(afterDel.status).toBe(404);
  });

  test("a project shows its storage usage", async () => {
    const headers = { Authorization: `Bearer ${await signToken({ sub: "usage-user-1" })}` };
    const created = await fetch(`${BASE}/api/v1/projects`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Usage" }),
    });
    const { project } = await created.json() as { project: { id: string } };
    const url = `${BASE}/api/v1/projects/${project.id}`;
    const usage = async () => (await (await fetch(url, { headers })).json() as { project: { storageUsage: unknown } }).project.storageUsage;
    expect(await usage()).toBeNull();

    const uploaded = await fetch(`${BASE}/api/v1/assets`, {
      method: "POST", headers: { ...headers, "X-Filename": "a.txt", "Content-Type": "text/plain", "X-Project-Id": project.id }, body: "12345",
    });
    expect(uploaded.status).toBe(201);
    const { asset } = await uploaded.json() as { asset: { id: string } };
    expect(await usage()).toMatchObject({ totalSize: 5, assetCount: 1 });

    expect((await fetch(`${BASE}/api/v1/assets/${asset.id}`, { method: "DELETE", headers })).status).toBe(204);
    expect(await usage()).toMatchObject({ totalSize: 0, assetCount: 0 });
    expect((await fetch(url, { method: "DELETE", headers })).status).toBe(204);
  });

  test("delete project by non-owner → 404", async () => {
    const ownerToken = await signToken({ sub: "owner-1" });
    const otherToken = await signToken({ sub: "other-1" });

    // Create as owner
    const createRes = await fetch(`${BASE}/api/v1/projects`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ name: "Owner Project" }),
    });
    const { project } = await createRes.json() as { project: { id: string } };

    // Try delete as other user
    const delRes = await fetch(`${BASE}/api/v1/projects/${project.id}`, {
      method: "DELETE",
      headers: { "Authorization": `Bearer ${otherToken}` },
    });
    expect(delRes.status).toBe(404);

    // Cleanup: delete as owner
    await fetch(`${BASE}/api/v1/projects/${project.id}`, {
      method: "DELETE",
      headers: { "Authorization": `Bearer ${ownerToken}` },
    });
  });

  async function api(token: string, method: string, path: string, body?: unknown) {
    return fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  describe("workspace privilege boundaries", () => {
    async function workspaceWithAdmin() {
      const suffix = crypto.randomUUID().slice(0, 8);
      const ownerToken = await signToken({ sub: `ws-owner-${suffix}` });
      const adminToken = await signToken({ sub: `ws-admin-${suffix}` });
      const res = await api(ownerToken, "POST", "/workspaces", { name: `ws-${suffix}` });
      const { workspace } = await res.json() as { workspace: { id: string } };
      expect((await api(ownerToken, "POST", `/workspaces/${workspace.id}/members`, { userId: `ws-admin-${suffix}`, role: "admin" })).status).toBe(201);
      return { ws: workspace.id, ownerId: `ws-owner-${suffix}`, adminId: `ws-admin-${suffix}`, ownerToken, adminToken, suffix };
    }

    test("an admin cannot promote themselves to owner", async () => {
      const { ws, adminId, adminToken } = await workspaceWithAdmin();
      expect((await api(adminToken, "PATCH", `/workspaces/${ws}/members/${adminId}`, { role: "owner" })).status).toBe(403);
    });

    test("an admin cannot add an owner, nor demote or remove the owner", async () => {
      const { ws, ownerId, adminToken, suffix } = await workspaceWithAdmin();
      expect((await api(adminToken, "POST", `/workspaces/${ws}/members`, { userId: `x-${suffix}`, role: "owner" })).status).toBe(403);
      expect((await api(adminToken, "PATCH", `/workspaces/${ws}/members/${ownerId}`, { role: "viewer" })).status).toBe(403);
      expect((await api(adminToken, "DELETE", `/workspaces/${ws}/members/${ownerId}`)).status).toBe(403);
    });

    test("an admin can still manage lower roles", async () => {
      const { ws, adminToken, suffix } = await workspaceWithAdmin();
      expect((await api(adminToken, "POST", `/workspaces/${ws}/members`, { userId: `ed-${suffix}`, role: "editor" })).status).toBe(201);
      expect((await api(adminToken, "PATCH", `/workspaces/${ws}/members/ed-${suffix}`, { role: "viewer" })).status).toBe(200);
    });

    test("project creation requires create_project in the target workspace", async () => {
      const { ws, ownerToken, suffix } = await workspaceWithAdmin();
      const outsider = await signToken({ sub: `outsider-${suffix}` });
      expect((await api(outsider, "POST", "/projects", { name: "planted", workspaceId: ws })).status).toBe(404);

      const viewer = await signToken({ sub: `viewer-${suffix}` });
      await api(ownerToken, "POST", `/workspaces/${ws}/members`, { userId: `viewer-${suffix}`, role: "viewer" });
      expect((await api(viewer, "POST", "/projects", { name: "nope", workspaceId: ws })).status).toBe(403);

      expect((await api(ownerToken, "POST", "/projects", { name: "ok", workspaceId: ws })).status).toBe(201);
    });

    test("a workspace with projects cannot be deleted until its projects are", async () => {
      const { ws, ownerToken } = await workspaceWithAdmin();
      const created = await api(ownerToken, "POST", "/projects", { name: "blocker", workspaceId: ws });
      const { project } = await created.json() as { project: { id: string } };

      const refused = await api(ownerToken, "DELETE", `/workspaces/${ws}`);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual(withDetail("Workspace still has projects"));
      expect((await api(ownerToken, "GET", `/workspaces/${ws}`)).status).toBe(200);

      expect((await api(ownerToken, "DELETE", `/projects/${project.id}`)).status).toBe(204);
      expect((await api(ownerToken, "DELETE", `/workspaces/${ws}`)).status).toBe(204);
      expect((await api(ownerToken, "GET", `/workspaces/${ws}`)).status).toBe(404);
    });
  });

  describe("workspace project roles", () => {
    const ROLES = ["owner", "admin", "editor", "viewer"] as const;
    type Role = (typeof ROLES)[number];

    async function workspaceWithRoles() {
      const suffix = crypto.randomUUID().slice(0, 8);
      const tokens = {} as Record<Role, string>;
      for (const role of ROLES) tokens[role] = await signToken({ sub: `${role}-${suffix}` });
      const res = await api(tokens.owner, "POST", "/workspaces", { name: `roles-${suffix}` });
      const { workspace } = await res.json() as { workspace: { id: string } };
      for (const role of ROLES.filter((r) => r !== "owner")) {
        expect((await api(tokens.owner, "POST", `/workspaces/${workspace.id}/members`, { userId: `${role}-${suffix}`, role })).status).toBe(201);
      }
      return { ws: workspace.id, tokens };
    }

    async function workspaceProject(token: string, ws: string): Promise<string> {
      const res = await api(token, "POST", "/projects", { name: "roles", workspaceId: ws });
      expect(res.status).toBe(201);
      return ((await res.json()) as { project: { id: string } }).project.id;
    }

    test("owner, admin and editor upload into a workspace project; viewer gets 404", async () => {
      const { ws, tokens } = await workspaceWithRoles();
      const projectId = await workspaceProject(tokens.owner, ws);
      const expected: Record<Role, number> = { owner: 201, admin: 201, editor: 201, viewer: 404 };
      const content = new TextEncoder().encode('{"role":true}');
      for (const role of ROLES) {
        const { status } = await uploadFileWithAuth(content, `${role}.json`, "application/json", tokens[role], projectId);
        expect(status, role).toBe(expected[role]);
      }
    });

    test("owner, admin and editor update a workspace project's asset; viewer gets 404", async () => {
      const { ws, tokens } = await workspaceWithRoles();
      const projectId = await workspaceProject(tokens.owner, ws);
      const { body } = await uploadFileWithAuth(new TextEncoder().encode("{}"), "a.json", "application/json", tokens.owner, projectId);
      const expected: Record<Role, number> = { owner: 200, admin: 200, editor: 200, viewer: 404 };
      for (const role of ROLES) {
        const res = await api(tokens[role], "PATCH", `/assets/${body.asset.id}`, { description: role });
        expect(res.status, role).toBe(expected[role]);
      }
    });

    test("only the workspace owner deletes a workspace project; others get 404", async () => {
      const { ws, tokens } = await workspaceWithRoles();
      const expected: Record<Role, number> = { owner: 204, admin: 404, editor: 404, viewer: 404 };
      for (const role of ROLES) {
        const projectId = await workspaceProject(tokens.owner, ws);
        expect((await api(tokens[role], "DELETE", `/projects/${projectId}`)).status, role).toBe(expected[role]);
        expect((await api(tokens.owner, "GET", `/projects/${projectId}`)).status, role).toBe(expected[role] === 204 ? 404 : 200);
      }
    });

    test("an admin who created a workspace project gets 404 on its delete; the owner gets 204", async () => {
      const { ws, tokens } = await workspaceWithRoles();
      const projectId = await workspaceProject(tokens.admin, ws);
      expect((await api(tokens.admin, "DELETE", `/projects/${projectId}`)).status).toBe(404);
      expect((await api(tokens.owner, "DELETE", `/projects/${projectId}`)).status).toBe(204);
    });
  });

  describe("list scopes", () => {
    async function ids(token: string, path: string, key: "assets" | "jobs" | "projects"): Promise<string[]> {
      const res = await api(token, "GET", path);
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, { id: string }[]>;
      return body[key].map((item) => item.id);
    }

    async function upload(token: string, projectId: string): Promise<string> {
      const { status, body } = await uploadFileWithAuth(new TextEncoder().encode("{}"), "a.json", "application/json", token, projectId);
      expect(status).toBe(201);
      return body.asset.id;
    }

    async function archiveJob(token: string, projectId: string): Promise<string> {
      const { status, body } = await uploadFileWithAuth(new TextEncoder().encode("PK\x03\x04"), "a.zip", "application/zip", token, projectId);
      expect(status).toBe(201);
      return body.asset.jobId;
    }

    async function workspaceProject(token: string, name: string): Promise<{ workspaceId: string; projectId: string }> {
      const { workspace } = await (await api(token, "POST", "/workspaces", { name })).json() as { workspace: { id: string } };
      const res = await api(token, "POST", "/projects", { name, workspaceId: workspace.id });
      expect(res.status).toBe(201);
      const { project } = await res.json() as { project: { id: string } };
      return { workspaceId: workspace.id, projectId: project.id };
    }

    test("assets include the caller's ownerless projects and workspace projects, not another user's", async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const me = await signToken({ sub: `lister-${suffix}` });
      const other = await signToken({ sub: `other-${suffix}` });
      const { workspace } = await (await api(me, "POST", "/workspaces", { name: `list-${suffix}` })).json() as { workspace: { id: string } };
      const created = await api(me, "POST", "/projects", { name: "ws", workspaceId: workspace.id });
      const { project: wsProject } = await created.json() as { project: { id: string } };

      const wsAsset = await upload(me, wsProject.id);
      const soloAsset = await upload(me, await createProjectForAuth(me));
      const foreignAsset = await upload(other, await createProjectForAuth(other));

      const listed = await ids(me, "/assets?limit=100", "assets");
      expect(listed.sort()).toEqual([soloAsset, wsAsset].sort());
      expect(listed).not.toContain(foreignAsset);
    });

    test("a workspace-scoped asset list leaves out the caller's ownerless and other-workspace assets", async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const me = await signToken({ sub: `ws-lister-${suffix}` });
      const a = await workspaceProject(me, `a-${suffix}`);
      const b = await workspaceProject(me, `b-${suffix}`);
      const inA = await upload(me, a.projectId);
      await upload(me, b.projectId);
      await upload(me, await createProjectForAuth(me));

      expect(await ids(me, `/assets?workspaceId=${a.workspaceId}&limit=100`, "assets")).toEqual([inA]);
    });

    test("unscoped jobs include the caller's workspace and ownerless jobs, not another user's", async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const me = await signToken({ sub: `job-lister-${suffix}` });
      const other = await signToken({ sub: `job-other-${suffix}` });
      const { projectId } = await workspaceProject(me, `jobs-${suffix}`);
      const wsJob = await archiveJob(me, projectId);
      const soloJob = await archiveJob(me, await createProjectForAuth(me));
      const foreignJob = await archiveJob(other, await createProjectForAuth(other));

      const listed = await ids(me, "/jobs?limit=100", "jobs");
      expect(listed.sort()).toEqual([soloJob, wsJob].sort());
      expect(listed).not.toContain(foreignJob);
    });

    test("a creator removed from the workspace loses its project and assets from the lists", async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const owner = await signToken({ sub: `ws-owner-${suffix}` });
      const creator = await signToken({ sub: `creator-${suffix}` });
      const { workspace } = await (await api(owner, "POST", "/workspaces", { name: `rm-${suffix}` })).json() as { workspace: { id: string } };
      expect((await api(owner, "POST", `/workspaces/${workspace.id}/members`, { userId: `creator-${suffix}`, role: "admin" })).status).toBe(201);
      const created = await api(creator, "POST", "/projects", { name: "left-behind", workspaceId: workspace.id });
      const { project } = await created.json() as { project: { id: string } };
      const assetId = await upload(creator, project.id);

      expect(await ids(creator, "/projects", "projects")).toEqual([project.id]);
      expect(await ids(creator, "/assets", "assets")).toEqual([assetId]);

      expect((await api(owner, "DELETE", `/workspaces/${workspace.id}/members/creator-${suffix}`)).status).toBe(204);
      expect((await api(creator, "GET", `/projects/${project.id}`)).status).toBe(404);
      expect(await ids(creator, "/projects", "projects")).toEqual([]);
      expect(await ids(creator, "/assets", "assets")).toEqual([]);
    });
  });
});
