import { notFoundResponse, problem, type NotFoundCode } from "../errors";
import type { Context } from "hono";
import type { AppEnv } from "../types";
import type { AuthUser, ServicePrincipal, ServiceRole } from "./types";
import type { Authorizer, AuthzRequest } from "./authorizer";
import { timed, type OnDecision } from "./decision-log";
import type { AssetMetadata } from "../asset/model";
import type { Job } from "../job/model";
import type { Member } from "../member/model";
import type { MemberStore } from "../member/repository";
import type { Project } from "../project/model";
import type { ProjectStore } from "../project/repository";
import { allows, withinPolicy, type ProjectAction, type WorkspaceAction } from "./permissions";
import type { Role } from "../../shared/api";

const SERVICE_CEILING = "editor" satisfies ServiceRole;

export type AccessContext = {
  user: AuthUser | null;
  sessionId: string | null;
  authorizer: Authorizer;
  members: MemberStore;
  projects: ProjectStore;
  onDecision?: OnDecision;
};

export type Denial = { ok: false; reason: "not_found" | "forbidden" };
export type Decision<T> = { ok: true; value: T } | Denial;
/** `project` is the row the decision was made on, for what else depends on it. Null for what an anonymous session owns. */
export type OwnedDecision<T> = { ok: true; value: T; project: Project | null } | Denial;

type AssetAction = Extract<ProjectAction, `${string}_asset`> | "manage_hosts";
type JobAction = Extract<ProjectAction, `${string}_job`>;

const notFound: Denial = { ok: false, reason: "not_found" };
const forbidden: Denial = { ok: false, reason: "forbidden" };

export function accessCtx(c: Context<AppEnv>): AccessContext {
  const { authorizer, members, onDecision } = c.get("tenancy");
  return {
    user: c.get("user"),
    sessionId: c.get("sessionId"),
    authorizer,
    members,
    projects: c.get("projects"),
    onDecision,
  };
}

async function permitted(ctx: Pick<AccessContext, "authorizer">, req: AuthzRequest): Promise<boolean> {
  return withinPolicy(req) && await ctx.authorizer.check(req);
}

export async function authorizeWorkspace(
  ctx: AccessContext,
  workspaceId: string,
  action: WorkspaceAction,
): Promise<Decision<Member>> {
  const user = ctx.user;
  if (!user) return notFound;
  return timed<Decision<Member>>(ctx.onDecision, { kind: "workspace", action }, async () => {
    const member = await ctx.members.find(workspaceId, user.id);
    if (!member) return notFound;
    const principal = { id: user.id, role: member.role };
    const ok = await permitted(ctx, { principal, workspaceId, resource: { kind: "workspace" }, action });
    return ok ? { ok: true, value: member } : forbidden;
  });
}

/** Who may reach a project without a workspace by ownership. */
export function ownerIdOf(user: AuthUser): string | null {
  return user.clientId || user.workspacesOnly ? null : user.id;
}

export async function authorizeProject(
  ctx: AccessContext,
  projectId: string,
  action: ProjectAction,
): Promise<Decision<Project>> {
  const user = ctx.user;
  if (!user) return notFound;
  const project = await ctx.projects.find(projectId);
  if (!project) return notFound;
  const { workspaceId } = project;
  if (!workspaceId) {
    const ownerId = ownerIdOf(user);
    return ownerId !== null && project.ownerId === ownerId ? { ok: true, value: project } : notFound;
  }
  return timed<Decision<Project>>(ctx.onDecision, { kind: "project", action }, async () => {
    const member = await ctx.members.find(workspaceId, user.id);
    if (!member) return notFound;
    return decideProject(ctx, project, workspaceId, { id: user.id, role: member.role }, action);
  });
}

export async function authorizeService(
  ctx: Pick<AccessContext, "authorizer" | "projects">,
  service: ServicePrincipal,
  target: { projectId: string; bucket: string },
  action: ProjectAction,
): Promise<Decision<Project>> {
  const { grant } = service;
  if (service.revokedAt !== null || grant.projectId !== target.projectId) return notFound;
  if (grant.bucket !== null && grant.bucket !== target.bucket) return notFound;
  const project = await ctx.projects.find(target.projectId);
  if (!project?.workspaceId) return notFound;
  if (!allows(SERVICE_CEILING, "project", action)) return forbidden;
  const principal = { id: `service:${service.id}`, role: service.grant.role };
  return decideProject(ctx, project, project.workspaceId, principal, action);
}

async function decideProject(
  ctx: Pick<AccessContext, "authorizer">,
  project: Project,
  workspaceId: string,
  principal: { id: string; role: Role },
  action: ProjectAction,
): Promise<Decision<Project>> {
  const resource = { kind: "project", projectId: project.id } as const;
  const ok = await permitted(ctx, { principal, workspaceId, resource, action });
  return ok ? { ok: true, value: project } : forbidden;
}

export async function authorizeAsset(
  ctx: AccessContext,
  asset: AssetMetadata | null,
  action: AssetAction,
): Promise<OwnedDecision<AssetMetadata>> {
  return authorizeOwned(ctx, asset, action);
}

export async function authorizeJob(
  ctx: AccessContext,
  job: Job | null,
  action: JobAction,
): Promise<OwnedDecision<Job>> {
  return authorizeOwned(ctx, job, action);
}

async function authorizeOwned<T extends { sessionId?: string; projectId?: string }>(
  ctx: AccessContext,
  target: T | null,
  action: AssetAction | JobAction,
): Promise<OwnedDecision<T>> {
  if (!target) return notFound;
  if (!ctx.user) {
    return ctx.sessionId && target.sessionId === ctx.sessionId ? { ok: true, value: target, project: null } : notFound;
  }
  if (!target.projectId) return notFound;
  const d = await authorizeProject(ctx, target.projectId, action);
  return d.ok ? { ok: true, value: target, project: d.value } : d;
}

export function deniedResponse(
  c: Context<AppEnv>,
  denial: Denial,
  opts: { notFound: NotFoundCode; forbiddenAs?: 403 | 404 },
): Response {
  if (denial.reason === "forbidden" && opts.forbiddenAs === 403) {
    return problem(c, "permission_denied", "Forbidden");
  }
  return notFoundResponse(c, opts.notFound);
}

if (import.meta.vitest) {
  const { test, expect, vi, describe, afterEach } = import.meta.vitest;

  const wsProject: Project = { id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u2", workspaceId: "ws1" };
  const ownerless: Project = { id: "p2", name: "Mine", createdAt: 0, updatedAt: 0, ownerId: "u1" };

  function ctx(opts: { user?: string; sessionId?: string; role?: Member["role"]; allow?: boolean } = {}) {
    const authorizer = { check: vi.fn(async () => opts.allow ?? true) };
    const projects: ProjectStore = {
      save: vi.fn(), list: vi.fn(async () => []), delete: vi.fn(),
      find: vi.fn(async (id: string) => [wsProject, ownerless].find((p) => p.id === id) ?? null),
      findMany: vi.fn(async () => []),
    };
    const members: MemberStore = {
      list: vi.fn(async () => ({ members: [] })), listForCaller: vi.fn(async () => []),
      find: vi.fn(async (workspaceId: string, userId: string) =>
        opts.role && workspaceId === "ws1" && userId === opts.user
          ? { workspaceId, userId, role: opts.role, createdAt: 0, updatedAt: 0 }
          : null),
    };
    const access: AccessContext = {
      user: opts.user ? { id: opts.user, sub: `idp|${opts.user}` } : null,
      sessionId: opts.sessionId ?? null,
      authorizer, members, projects,
    };
    return { access, authorizer };
  }

  function asset(overrides: Partial<AssetMetadata> = {}): AssetMetadata {
    return { id: "a1", filename: "f.txt", contentType: "text/plain", size: 10, createdAt: 0, expiresAt: 0, ...overrides };
  }

  function job(overrides: Partial<Job> = {}): Job {
    return { id: "j1", assetId: "a1", type: "archive-extraction", status: "pending", createdAt: 0, updatedAt: 0, ...overrides };
  }

  const NOT_FOUND = { ok: false, reason: "not_found" };
  const FORBIDDEN = { ok: false, reason: "forbidden" };

  describe("anonymous callers", () => {
    test("reach an asset or job of their own session", async () => {
      const { access } = ctx({ sessionId: "s1" });
      expect(await authorizeAsset(access, asset({ sessionId: "s1" }), "read_asset")).toEqual({ ok: true, value: asset({ sessionId: "s1" }), project: null });
      expect(await authorizeJob(access, job({ sessionId: "s1" }), "read_job")).toEqual({ ok: true, value: job({ sessionId: "s1" }), project: null });
    });

    test("do not reach another session's asset or job", async () => {
      const { access } = ctx({ sessionId: "s2" });
      expect(await authorizeAsset(access, asset({ sessionId: "s1" }), "read_asset")).toEqual(NOT_FOUND);
      expect(await authorizeJob(access, job({ sessionId: "s1" }), "read_job")).toEqual(NOT_FOUND);
    });

    test("without a session reach nothing, and a sessionless asset is nobody's", async () => {
      expect(await authorizeAsset(ctx().access, asset({ sessionId: "s1" }), "read_asset")).toEqual(NOT_FOUND);
      expect(await authorizeAsset(ctx({ sessionId: "s1" }).access, asset(), "read_asset")).toEqual(NOT_FOUND);
    });

    test("never reach a project or workspace", async () => {
      expect(await authorizeProject(ctx({ sessionId: "s1" }).access, "p2", "read")).toEqual(NOT_FOUND);
      expect(await authorizeWorkspace(ctx({ sessionId: "s1" }).access, "ws1", "read")).toEqual(NOT_FOUND);
    });
  });

  describe("authenticated callers", () => {
    test("a missing asset or job is not_found", async () => {
      expect(await authorizeAsset(ctx({ user: "u1", role: "owner" }).access, null, "read_asset")).toEqual(NOT_FOUND);
      expect(await authorizeJob(ctx({ user: "u1", role: "owner" }).access, null, "read_job")).toEqual(NOT_FOUND);
    });

    test("an asset or job outside any project is not_found, even with a matching session", async () => {
      expect(await authorizeAsset(ctx({ user: "u1", sessionId: "s1" }).access, asset({ sessionId: "s1" }), "read_asset")).toEqual(NOT_FOUND);
      expect(await authorizeJob(ctx({ user: "u1" }).access, job(), "read_job")).toEqual(NOT_FOUND);
    });

    test("an asset in a missing project is not_found", async () => {
      expect(await authorizeAsset(ctx({ user: "u1", role: "owner" }).access, asset({ projectId: "gone" }), "read_asset")).toEqual(NOT_FOUND);
    });

    test("a member the floor and the authorizer allow reaches the asset, and the project is the resource", async () => {
      const { access, authorizer } = ctx({ user: "u1", role: "editor" });
      expect(await authorizeAsset(access, asset({ projectId: "p1" }), "update_asset")).toEqual({ ok: true, value: asset({ projectId: "p1" }), project: wsProject });
      expect(authorizer.check).toHaveBeenCalledWith({
        principal: { id: "u1", role: "editor" },
        workspaceId: "ws1",
        resource: { kind: "project", projectId: "p1" },
        action: "update_asset",
      });
    });

    test("a member the floor and the authorizer allow reaches the job", async () => {
      const { access, authorizer } = ctx({ user: "u1", role: "editor" });
      expect(await authorizeJob(access, job({ projectId: "p1" }), "retry_job")).toEqual({ ok: true, value: job({ projectId: "p1" }), project: wsProject });
      expect(authorizer.check).toHaveBeenCalledWith(expect.objectContaining({ action: "retry_job" }));
    });

    test("a non-member is not_found and the authorizer is not asked", async () => {
      const { access, authorizer } = ctx({ user: "u1" });
      expect(await authorizeAsset(access, asset({ projectId: "p1" }), "read_asset")).toEqual(NOT_FOUND);
      expect(await authorizeJob(access, job({ projectId: "p1" }), "read_job")).toEqual(NOT_FOUND);
      expect(await authorizeProject(access, "p1", "read")).toEqual(NOT_FOUND);
      expect(await authorizeWorkspace(access, "ws1", "read")).toEqual(NOT_FOUND);
      expect(authorizer.check).not.toHaveBeenCalled();
    });

    test("a member the authorizer refuses is forbidden", async () => {
      const { access } = ctx({ user: "u1", role: "owner", allow: false });
      expect(await authorizeAsset(access, asset({ projectId: "p1" }), "read_asset")).toEqual(FORBIDDEN);
      expect(await authorizeProject(access, "p1", "delete")).toEqual(FORBIDDEN);
      expect(await authorizeWorkspace(access, "ws1", "delete")).toEqual(FORBIDDEN);
    });

    test("the role floor refuses a viewer's upload though the authorizer allows everything, and never asks it", async () => {
      const { access, authorizer } = ctx({ user: "u1", role: "viewer", allow: true });
      expect(await authorizeProject(access, "p1", "create_asset")).toEqual(FORBIDDEN);
      expect(await authorizeWorkspace(access, "ws1", "create_project")).toEqual(FORBIDDEN);
      expect(authorizer.check).not.toHaveBeenCalled();
    });

    test("an ownerless project is its creator's alone, without the authorizer", async () => {
      const mine = ctx({ user: "u1" });
      expect(await authorizeProject(mine.access, "p2", "delete")).toEqual({ ok: true, value: ownerless });
      expect(await authorizeAsset(mine.access, asset({ projectId: "p2" }), "delete_asset")).toEqual({ ok: true, value: asset({ projectId: "p2" }), project: ownerless });
      expect(mine.authorizer.check).not.toHaveBeenCalled();
      expect(await authorizeProject(ctx({ user: "u3" }).access, "p2", "read")).toEqual(NOT_FOUND);
    });

    test("a workspace project's creator who is not a member is not_found", async () => {
      expect(await authorizeProject(ctx({ user: "u2" }).access, "p1", "read")).toEqual(NOT_FOUND);
    });

    test("authorizeWorkspace returns the caller's membership", async () => {
      const d = await authorizeWorkspace(ctx({ user: "u1", role: "admin" }).access, "ws1", "manage_members");
      expect(d).toEqual({ ok: true, value: expect.objectContaining({ userId: "u1", role: "admin" }) });
    });
  });

  describe("service principals", () => {
    function service(over: Partial<ServicePrincipal["grant"]> = {}, revokedAt: number | null = null): ServicePrincipal {
      return { kind: "service", id: "cred1", grant: { projectId: "p1", bucket: "media", role: "editor", ...over }, revokedAt };
    }
    const media = { projectId: "p1", bucket: "media" };

    test("reach their own project and bucket with the service principal and their role", async () => {
      const { access, authorizer } = ctx();
      expect(await authorizeService(access, service(), media, "create_asset")).toEqual({ ok: true, value: wsProject });
      expect(authorizer.check).toHaveBeenCalledWith({
        principal: { id: "service:cred1", role: "editor" },
        workspaceId: "ws1",
        resource: { kind: "project", projectId: "p1" },
        action: "create_asset",
      });
    });

    test("another project, another bucket or a missing project is not_found and the authorizer is not asked", async () => {
      const { access, authorizer } = ctx();
      expect(await authorizeService(access, service(), { projectId: "p2", bucket: "media" }, "read_asset")).toEqual(NOT_FOUND);
      expect(await authorizeService(access, service(), { projectId: "p1", bucket: "other" }, "read_asset")).toEqual(NOT_FOUND);
      expect(await authorizeService(access, service({ projectId: "gone" }), { projectId: "gone", bucket: "media" }, "read_asset")).toEqual(NOT_FOUND);
      expect(authorizer.check).not.toHaveBeenCalled();
    });

    test("a grant with no bucket reaches every bucket of its project", async () => {
      const { access } = ctx();
      expect((await authorizeService(access, service({ bucket: null }), { projectId: "p1", bucket: "other" }, "read_asset")).ok).toBe(true);
    });

    test("an action above the role is forbidden by the floor", async () => {
      const { access, authorizer } = ctx();
      expect(await authorizeService(access, service({ role: "viewer" }), media, "create_asset")).toEqual(FORBIDDEN);
      expect(await authorizeService(access, service(), media, "manage_compat")).toEqual(FORBIDDEN);
      expect(authorizer.check).not.toHaveBeenCalled();
    });

    test("a grant whose stored role is above editor still cannot act above editor", async () => {
      const { access, authorizer } = ctx();
      for (const role of ["admin", "owner"]) {
        const grant = service({ role: role as ServicePrincipal["grant"]["role"] });
        for (const action of ["delete", "manage_compat", "manage_webhooks"] as const) {
          expect(await authorizeService(access, grant, media, action)).toEqual(FORBIDDEN);
        }
      }
      expect(authorizer.check).not.toHaveBeenCalled();
    });

    test("an authorizer refusal is forbidden", async () => {
      expect(await authorizeService(ctx({ allow: false }).access, service(), media, "read_asset")).toEqual(FORBIDDEN);
    });

    test("a revoked credential is not_found", async () => {
      const { access, authorizer } = ctx();
      expect(await authorizeService(access, service({}, 1), media, "read_asset")).toEqual(NOT_FOUND);
      expect(authorizer.check).not.toHaveBeenCalled();
    });

    test("a project outside any workspace is never reached by a service", async () => {
      const { access, authorizer } = ctx();
      const own = service({ projectId: "p2" });
      expect(await authorizeService(access, own, { projectId: "p2", bucket: "media" }, "read_asset")).toEqual(NOT_FOUND);
      expect(authorizer.check).not.toHaveBeenCalled();
    });
  });

  describe("through CerbosAuthorizer", () => {
    afterEach(() => vi.unstubAllGlobals());

    function stubCerbos(effect: string) {
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { resources: Array<{ actions: string[] }> };
        return new Response(JSON.stringify({ results: [{ actions: { [body.resources[0].actions[0]]: effect } }] }));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    async function withCerbos(role: Member["role"]) {
      const { CerbosAuthorizer } = await import("./authorizer");
      const { access } = ctx({ user: "u1", role });
      return { ...access, authorizer: new CerbosAuthorizer("http://pdp") };
    }

    test("an asset check names the project as the Cerbos resource, with its workspace as an attribute", async () => {
      const fetchMock = stubCerbos("EFFECT_ALLOW");
      expect((await authorizeAsset(await withCerbos("editor"), asset({ projectId: "p1" }), "update_asset")).ok).toBe(true);
      expect(fetchMock.mock.calls[0][0]).toBe("http://pdp/api/check/resources");
      expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
        principal: { id: "u1", roles: ["editor"] },
        resources: [{ resource: { kind: "project", id: "p1", attr: { workspaceId: "ws1" } }, actions: ["update_asset"] }],
      });
    });

    test("a workspace check names the workspace as the Cerbos resource, and a Cerbos deny is forbidden", async () => {
      const fetchMock = stubCerbos("EFFECT_DENY");
      expect(await authorizeWorkspace(await withCerbos("owner"), "ws1", "delete")).toEqual(FORBIDDEN);
      expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
        principal: { id: "u1", roles: ["owner"] },
        resources: [{ resource: { kind: "workspace", id: "ws1", attr: { workspaceId: "ws1" } }, actions: ["delete"] }],
      });
    });

    test.each([
      ["a non-2xx answer", async () => new Response("boom", { status: 500 })],
      ["a refused connection", async () => { throw new TypeError("fetch failed"); }],
      ["a timeout", async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }],
    ])("%s makes the decision unavailable instead of denied", async (_, answer) => {
      const { TenancyUnavailableError } = await import("../tenancy/port");
      vi.stubGlobal("fetch", vi.fn(answer));
      await expect(authorizeProject(await withCerbos("editor"), "p1", "read")).rejects.toBeInstanceOf(TenancyUnavailableError);
    });
  });

  describe("deniedResponse", () => {
    const missing = { status: 404, body: { status: 404, title: "Not Found", code: "asset_not_found", detail: "Asset not found" } };
    async function respond(denial: Denial, forbiddenAs?: 403 | 404) {
      const { Hono } = await import("hono");
      const app = new Hono<AppEnv>().get("/", (c) => deniedResponse(c, denial, { notFound: "asset_not_found", forbiddenAs }));
      const res = await app.request("/");
      return { status: res.status, body: await res.json() };
    }

    test("not_found is 404 with the route's message, whatever forbiddenAs says", async () => {
      expect(await respond({ ok: false, reason: "not_found" })).toEqual(missing);
      expect(await respond({ ok: false, reason: "not_found" }, 403)).toEqual(missing);
    });

    test("forbidden is 404 by default and 403 when the route asks for it", async () => {
      expect(await respond({ ok: false, reason: "forbidden" })).toEqual(missing);
      expect(await respond({ ok: false, reason: "forbidden" }, 404)).toEqual(missing);
      expect(await respond({ ok: false, reason: "forbidden" }, 403)).toEqual({ status: 403, body: { status: 403, title: "Forbidden", code: "permission_denied", detail: "Forbidden" } });
    });
  });
}
