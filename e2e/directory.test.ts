import { withDetail } from "../core/errors.testing";
import { decodeJwt } from "jose";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { BASE, signToken, uploadFile, uploadFileWithAuth } from "./helpers";
import { directoryControl, type Outage } from "./directory-control";
import { loadDirectoryFixture } from "./directory-fixture";

const fixture = loadDirectoryFixture();
const directory = directoryControl(fixture.origin);
const { owner, admin, editor, viewer } = fixture.members;
const workspaceId = fixture.workspace.id;
const BYTES = new TextEncoder().encode("hello");
const CHECK = "POST /api/permissions/check";

type Caller = { token: string };

async function serve({ token }: Caller, method: string, path: string, payload?: unknown) {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body: any = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, body };
}

async function upload({ token }: Caller, projectId: string): Promise<{ status: number; id?: string }> {
  const { status, body } = await uploadFileWithAuth(BYTES, "hello.txt", "text/plain", token, projectId);
  return { status, id: body?.asset?.id };
}

const createProject = (caller: Caller, workspace = workspaceId) =>
  serve(caller, "POST", "/projects", { name: `p-${Date.now()}`, workspaceId: workspace });

const claimHost = (caller: Caller, assetId: string | undefined) =>
  serve(caller, "POST", `/assets/${assetId}/hosts`, { hostname: `h-${Date.now()}` });

const UNAVAILABLE = { status: 503, body: withDetail("Authorization service unavailable") };

describe("Serve with an external directory", () => {
  let project = "";

  beforeAll(async () => {
    const created = await createProject(owner);
    expect(created.status).toBe(201);
    project = created.body.project.id;
  });

  afterEach(async () => {
    await directory.setFault(null);
    await directory.setOutage(null);
  });

  test("a member sees the storage usage of the project and the workspace, and an outsider sees neither", async () => {
    const used = (await createProject(owner)).body.project.id;
    expect((await serve(viewer, "GET", `/projects/${used}`)).body.project.storageUsage).toBeNull();
    const { id } = await upload(editor, used);

    expect((await serve(viewer, "GET", `/projects/${used}`)).body.project.storageUsage).toMatchObject({ totalSize: BYTES.length, assetCount: 1 });
    const inWorkspace = (await serve(viewer, "GET", `/workspaces/${workspaceId}`)).body.workspace.storageUsage;
    expect(inWorkspace.totalSize).toBeGreaterThanOrEqual(BYTES.length);
    for (const path of [`/projects/${used}`, `/workspaces/${workspaceId}`]) {
      const hidden = await serve(fixture.outsider, "GET", path);
      expect(hidden.status).toBe(404);
      expect(JSON.stringify(hidden.body)).not.toContain("storageUsage");
    }

    expect((await serve(editor, "DELETE", `/assets/${id}`)).status).toBe(204);
    expect((await serve(owner, "DELETE", `/projects/${used}`)).status).toBe(204);
  });

  test("GET /me lists the caller's workspaces with the mapped role", async () => {
    for (const [role, person] of Object.entries(fixture.members)) {
      const { status, body } = await serve(person, "GET", "/me");
      expect(status).toBe(200);
      expect(body.user.sub).toBe(decodeJwt(person.token).sub);
      expect(body.workspaces.map((w: { id: string; role: string }) => [w.id, w.role])).toEqual([[workspaceId, role]]);
    }
  });

  test("an editor uploads and updates in a team project, and a viewer gets 404", async () => {
    const { status, id } = await upload(editor, project);
    expect(status).toBe(201);
    expect((await upload(viewer, project)).status).toBe(404);
    expect((await serve(editor, "PATCH", `/assets/${id}`, { description: "by the editor" })).status).toBe(200);
    expect((await serve(viewer, "PATCH", `/assets/${id}`, { description: "by the viewer" })).status).toBe(404);
  });

  test("a viewer lists the team's assets", async () => {
    const { id } = await upload(editor, project);
    const listed = await serve(viewer, "GET", `/assets?workspaceId=${workspaceId}`);
    expect(listed.status).toBe(200);
    expect(listed.body.assets.map((a: { id: string }) => a.id)).toContain(id);
  });

  test("project create: admin 201, editor 403, and 400 without a workspace", async () => {
    expect((await createProject(admin)).status).toBe(201);
    expect((await createProject(editor)).status).toBe(403);
    expect(await serve(owner, "POST", "/projects", { name: "ownerless" })).toMatchObject({
      status: 400, body: withDetail("workspaceId is required"),
    });
  });

  test("project delete stays with the owner", async () => {
    const doomed = (await createProject(owner)).body.project.id;
    expect((await serve(admin, "DELETE", `/projects/${doomed}`)).status).toBe(404);
    expect((await serve(owner, "DELETE", `/projects/${doomed}`)).status).toBe(204);
  });

  test.each([
    ["an outsider", fixture.outsider],
    ["a removed member", fixture.removedMember],
    ["a member whose role is outside the contract", fixture.memberOutsideContract],
  ])("%s reaches nothing in the workspace", async (_, caller) => {
    expect((await serve(caller, "GET", `/projects/${project}`)).status).toBe(404);
    expect((await serve(caller, "GET", `/assets?workspaceId=${workspaceId}`)).status).toBe(404);
    expect((await createProject(caller)).status).toBe(404);
    expect((await upload(caller, project)).status).toBe(404);
  });

  test("the owner of a deactivated workspace reaches nothing in it", async () => {
    const { workspaceId: closed, member } = fixture.deactivated;
    expect((await serve(member, "GET", "/me")).body.workspaces).toEqual([]);
    expect((await createProject(member, closed)).status).toBe(404);
  });

  test("workspace and member writes answer 405", async () => {
    const writes: [string, string, unknown?][] = [
      ["POST", "/workspaces", { name: "x" }],
      ["DELETE", `/workspaces/${workspaceId}`],
      ["POST", `/workspaces/${workspaceId}/members`, { userId: fixture.outsider.id, role: "viewer" }],
      ["PATCH", `/workspaces/${workspaceId}/members/${viewer.id}`, { role: "editor" }],
      ["DELETE", `/workspaces/${workspaceId}/members/${viewer.id}`],
    ];
    for (const caller of [owner, viewer]) {
      for (const [method, path, body] of writes) {
        expect({ method, path, ...(await serve(caller, method, path, body)) }).toMatchObject({ method, path, status: 405 });
      }
    }
  });

  test("a valid token the directory refuses answers the neutral 401", async () => {
    for (const caller of [fixture.unknown, fixture.disabled]) {
      expect(await serve(caller, "GET", "/me")).toMatchObject({
        status: 401, body: withDetail("No directory user is linked to this identity"),
      });
    }
  });

  test("an invalid token never reaches the directory", async () => {
    const before = (await directory.requests()).length;
    for (const token of Object.values(fixture.invalid)) expect((await serve({ token }, "GET", "/me")).status).toBe(401);
    expect((await directory.requests()).slice(before)).toEqual([]);
  });

  test("a warm project request costs one membership read and one check", async () => {
    const { id } = await upload(editor, project);
    for (const [request, status] of [[() => upload(editor, project), 201], [() => claimHost(editor, id), 503]] as const) {
      const before = (await directory.requests()).length;
      expect((await request()).status).toBe(status);
      expect((await directory.requests()).slice(before)).toEqual(["GET /api/workspaces", CHECK]);
    }
  });

  test("a directory that allows everything gives no one more than their role", async () => {
    await directory.setFault("allows-everything");
    expect((await upload(editor, project)).status).toBe(201);
    expect((await upload(viewer, project)).status).toBe(404);
    expect((await createProject(viewer)).status).toBe(403);
    expect((await createProject(editor)).status).toBe(403);
    expect((await serve(admin, "DELETE", `/projects/${project}`)).status).toBe(404);
    expect((await upload(fixture.outsider, project)).status).toBe(404);
  });

  test("a directory that denies everything takes away what the role allows", async () => {
    await directory.setFault("denies-everything");
    expect((await upload(owner, project)).status).toBe(404);
    expect((await createProject(owner)).status).toBe(403);
  });

  test.each<Outage["mode"]>([201, 403, 429, 500, "hang", "disconnect", "redirect", "not-json", "string-decision"])(
    "a permission check that ends in %s answers 503 and allows nothing",
    async (mode) => {
      const before = (await serve(owner, "GET", `/projects?workspaceId=${workspaceId}`)).body.projects.length;
      await directory.setOutage({ route: CHECK, mode });
      const seen = (await directory.requests()).length;
      const res = await createProject(owner);
      expect(res).toMatchObject(UNAVAILABLE);
      expect(res.headers.get("Retry-After")).toBe("5");
      expect((await directory.requests()).slice(seen)).toEqual(["GET /api/workspaces", CHECK]);
      await directory.setOutage(null);
      expect((await serve(owner, "GET", `/projects?workspaceId=${workspaceId}`)).body.projects).toHaveLength(before);
    },
  );

  test("a program that SERVICE_CLIENTS lists works in its workspace, and the directory is not asked about it", async () => {
    const program = { token: await signToken({ sub: "e2e-program@clients", azp: "e2e-program" }) };
    const before = (await directory.requests()).length;
    const { status, id } = await upload(program, project);
    expect(status).toBe(201);
    expect((await serve(program, "DELETE", `/assets/${id}`)).status).toBe(204);
    expect((await serve(program, "DELETE", `/projects/${project}`)).status).toBe(404);
    expect((await serve(program, "GET", `/workspaces/${workspaceId}/members`)).status).toBe(404);
    expect((await directory.requests()).slice(before)).toEqual([]);
  });

  test("while the directory is down, signed-in routes answer 503 and anonymous ones still work", async () => {
    const anonymous = await uploadFile(BYTES, "public.txt", "text/plain");
    await directory.setOutage({ route: "GET /api/workspaces", mode: "disconnect" });
    for (const path of ["/me", `/projects/${project}`]) expect(await serve(owner, "GET", path)).toMatchObject(UNAVAILABLE);
    expect((await uploadFile(BYTES, "still.txt", "text/plain")).status).toBe(201);
    const file = await fetch(`${BASE}/files/${anonymous.body.asset.id}/public.txt`);
    expect(file.status).toBe(200);
    expect(await file.text()).toBe("hello");
  });

  test("an alias change, then a removal, take effect on the next request", async () => {
    const { alias } = fixture.workspace;
    const members = [
      { user_id: owner.id, role: "owner" }, { user_id: admin.id, role: "maintainer" },
      { user_id: viewer.id, role: "reader" }, { user_id: fixture.viewerWithPlatformRole.id, role: "reader" },
      { user_id: fixture.memberOutsideContract.id, role: "billing" },
    ];
    try {
      await directory.patchTeam({ alias: `${alias}-renamed` });
      expect((await upload(editor, project)).status).toBe(201);
      await directory.patchTeam({ members });
      expect((await upload(editor, project)).status).toBe(404);
    } finally {
      await directory.patchTeam({ alias, members: [...members, { user_id: editor.id, role: "writer" }] });
    }
    expect((await upload(editor, project)).status).toBe(201);
  });
});
