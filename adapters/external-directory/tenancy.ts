import type { KeyValue } from "../../core/kv/port";
import type { AuthUser, UserCaller } from "../../core/auth/types";
import type { Tenancy, TenantScope } from "../../core/tenancy/port";
import type { DirectoryClient } from "./client";
import { forgetDirectoryUserId, resolveDirectoryUserId, type IdentityMemory, type IdentityRealm } from "./identity";
import { DirectorySession } from "./session";
import { DirectoryMemberStore, DirectoryWorkspaceStore } from "./stores";
import { DirectoryAuthorizer } from "./authorizer";

const ANONYMOUS_SCOPE: TenantScope = {
  workspaces: { find: async () => null, findMany: async () => [] },
  members: { find: async () => null, list: async () => ({ members: [] }), listForCaller: async () => [] },
  authorizer: { check: async () => false },
  admin: null,
};

export class DirectoryTenancy implements Tenancy<UserCaller> {
  constructor(private readonly deps: { client: DirectoryClient; kv: KeyValue; realm: IdentityRealm; memory?: IdentityMemory }) {}

  async enter(caller: UserCaller | null, options?: { readAhead: boolean }): Promise<{ user: AuthUser | null; scope: TenantScope }> {
    if (!caller) return { user: null, scope: ANONYMOUS_SCOPE };
    const id = await resolveDirectoryUserId(caller, this.deps);
    const session = new DirectorySession(this.deps.client, caller.credential, id, () => forgetDirectoryUserId(caller.sub, this.deps));
    // Whoever asks for the snapshot gets its error. A request that never asks has no use for it.
    if (options?.readAhead) session.snapshot().catch(() => {});
    return {
      user: { id, sub: caller.sub, email: caller.email, name: caller.name },
      scope: {
        workspaces: new DirectoryWorkspaceStore(session),
        members: new DirectoryMemberStore(session),
        authorizer: new DirectoryAuthorizer(session),
        admin: null,
      },
    };
  }
}

if (import.meta.vitest) {
  const { test, expect, describe, vi } = import.meta.vitest;
  const { Hono } = await import("hono");
  const { MemoryKeyValue } = await import("../memory/memory-kv");
  const { BearerCredential } = await import("../../core/auth/types");
  const { DirectoryClient } = await import("./client");
  const { identityMemory } = await import("./identity");
  const { TenancyUnavailableError, UnknownAccountError } = await import("../../core/tenancy/port");
  const { SimpleAuthorizer } = await import("../../core/auth/permissions");
  const { withServiceClients } = await import("../../core/tenancy/service-clients");
  const { enterCaller, tenancyMiddleware, tenancyErrorResponse } = await import("../../core/tenancy/middleware");
  const { accessCtx, authorizeAsset, authorizeProject } = await import("../../core/auth/access");
  type AppEnv = import("../../core/types").AppEnv;
  type ProjectStore = import("../../core/project/repository").ProjectStore;
  type AssetMetadata = import("../../core/asset/model").AssetMetadata;

  const asset = (owner: Pick<AssetMetadata, "sessionId" | "projectId">): AssetMetadata =>
    ({ id: "a1", filename: "f.txt", contentType: "text/plain", size: 1, createdAt: 0, expiresAt: 0, ...owner });

  const caller: UserCaller = { kind: "user", sub: "idp|will", email: { address: "will@example.test", verified: false }, credential: new BearerCredential("t") };
  const realm = { issuer: "https://idp.example.test/", origin: "http://directory.test" };
  const teamProject = { id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "acc-alice", workspaceId: "ws1" };
  const projects: ProjectStore = {
    save: async () => {}, list: async () => [], delete: async () => "deleted",
    find: async (id) => (id === teamProject.id ? teamProject : null),
    findMany: async (ids) => (ids.includes(teamProject.id) ? [teamProject] : []),
  };

  function fakeDirectory() {
    const calls: string[] = [];
    const answers: Record<string, unknown> = {
      "GET /api/users/me": { id: "acc-will" },
      "GET /api/workspaces": [
        { id: "ws1", name: "Team", alias: "team", members: [{ user_id: "acc-will", role: "writer" }, { user_id: "acc-alice", role: "owner" }] },
        { id: "ws2", name: "will", alias: "will", members: [{ user_id: "acc-will", role: "owner" }] },
      ],
      "POST /api/permissions/check": { allowed: true },
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      const call = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
      calls.push(call);
      const answer = answers[call];
      if (answer === "hang") return new Promise<Response>(() => {});
      return typeof answer === "number" ? new Response(null, { status: answer }) : Response.json(answer);
    };
    return { calls, answers, client: new DirectoryClient("http://directory.test", fetchImpl) };
  }

  function serve(tenancy: Tenancy<UserCaller>) {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("caller", caller);
      c.set("projects", projects);
      c.set("sessionId", null);
      await next();
    });
    app.use("*", tenancyMiddleware(withServiceClients(tenancy, new SimpleAuthorizer())));
    app.post("/api/v1/assets", async (c) => c.json(await authorizeProject(accessCtx(c), "p1", "create_asset")));
    app.post("/api/v1/slow-body", async (c) => {
      await c.req.text();
      return c.json(await authorizeProject(accessCtx(c), "p1", "create_asset"));
    });
    app.get("/api/v1/me", async (c) => {
      const { members, workspaces } = c.get("tenancy");
      const mine = await members.listForCaller();
      return c.json(await Promise.all(mine.map((m) => workspaces.find(m.workspaceId))));
    });
    app.get("/api/v1/assets/session-asset", async (c) => c.json(await authorizeAsset(accessCtx(c), asset({ sessionId: "s1" }), "read_asset")));
    app.get("/api/v1/health", (c) => c.json({ ok: true }));
    app.get("/files/restricted", async (c) => {
      await enterCaller(c, c.get("caller"));
      return c.json(await authorizeAsset(accessCtx(c), asset({ projectId: "p1" }), "read_asset"));
    });
    return app;
  }

  async function callsFor(app: ReturnType<typeof serve>, calls: string[], path: string, method = "GET") {
    const before = calls.length;
    const res = await app.request(path, { method });
    expect(res.status).toBe(200);
    return calls.slice(before);
  }

  describe("DirectoryTenancy call budget", () => {
    test("warm identity cache: a project route makes 2 calls, /me and a session asset read 1, health 0", async () => {
      const { calls, client } = fakeDirectory();
      const app = serve(new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }));
      await app.request("/api/v1/health");
      await callsFor(app, calls, "/api/v1/me");
      expect(await callsFor(app, calls, "/api/v1/assets", "POST")).toEqual(["GET /api/workspaces", "POST /api/permissions/check"]);
      expect(await callsFor(app, calls, "/api/v1/me")).toEqual(["GET /api/workspaces"]);
      expect(await callsFor(app, calls, "/api/v1/assets/session-asset")).toEqual(["GET /api/workspaces"]);
      expect(await callsFor(app, calls, "/api/v1/health")).toEqual([]);
    });

    test("a cold identity cache adds the one /me lookup", async () => {
      const { calls, client } = fakeDirectory();
      const app = serve(new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }));
      expect(await callsFor(app, calls, "/api/v1/assets", "POST")).toEqual([
        "GET /api/users/me", "GET /api/workspaces", "POST /api/permissions/check",
      ]);
    });

    test("a restricted file read that binds the caller costs 2 calls warm and 3 cold", async () => {
      const { calls, client } = fakeDirectory();
      const app = serve(new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }));
      expect(await callsFor(app, calls, "/files/restricted")).toHaveLength(3);
      expect(await callsFor(app, calls, "/files/restricted")).toEqual(["GET /api/workspaces", "POST /api/permissions/check"]);
    });

    test("the bound directory user is the directory's user, keeping the token's profile", async () => {
      const { client } = fakeDirectory();
      const { user, scope } = await new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }).enter(caller);
      expect(user).toEqual({ id: "acc-will", sub: "idp|will", email: { address: "will@example.test", verified: false }, name: undefined });
      expect(scope.admin).toBeNull();
    });

    test("the membership read starts before the request asks for it, and only once", async () => {
      const { calls, client } = fakeDirectory();
      const { scope } = await new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }).enter(caller, { readAhead: true });
      expect(calls).toEqual(["GET /api/users/me", "GET /api/workspaces"]);
      await scope.members.find("ws1", "acc-will");
      expect(calls).toHaveLength(2);
    });

    test("a member removed while the body of a request is on its way is refused", async () => {
      const { answers, client } = fakeDirectory();
      const app = serve(new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }));
      let finish = () => {};
      const body = new ReadableStream<Uint8Array>({ start(controller) { finish = () => controller.close(); } });
      const pending = app.request("/api/v1/slow-body", { method: "POST", body, duplex: "half" } as RequestInit);
      await new Promise((resolve) => setTimeout(resolve, 20));
      answers["GET /api/workspaces"] = [];
      finish();
      expect(await (await pending).json()).toEqual({ ok: false, reason: "not_found" });
    });

    test.each([200, 401, 503, "hang"] as const)("a read that needs no membership answers the same when the directory answers %s", async (answer) => {
      const { calls, answers, client } = fakeDirectory();
      const app = serve(new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }));
      await app.request("/api/v1/me");
      if (answer !== 200) answers["GET /api/workspaces"] = answer;
      const before = calls.length;
      const res = await app.request("/api/v1/assets/session-asset");
      expect([res.status, await res.json()]).toEqual([200, { ok: false, reason: "not_found" }]);
      expect(calls.slice(before)).toEqual(["GET /api/workspaces"]);
      await new Promise((resolve) => setTimeout(resolve));
    });

    test("every request reads the memberships again, so a removed member is refused at once", async () => {
      const { answers, client } = fakeDirectory();
      const app = serve(new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }));
      const upload = async () => (await app.request("/api/v1/assets", { method: "POST" })).json();
      expect(await upload()).toMatchObject({ ok: true });
      answers["GET /api/workspaces"] = [];
      expect(await upload()).toEqual({ ok: false, reason: "not_found" });
    });

    test("only a consumed directory error logs the first 20 paths and codes", async () => {
      const { answers, client } = fakeDirectory();
      const app = serve(new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }));
      app.onError((err, c) => tenancyErrorResponse(err, c, true) ?? c.text("unexpected", 500));
      const members = Array.from({ length: 5000 }, (_, i) => ({ user_id: "private".repeat(40) + i, role: "reader" }));
      answers["GET /api/workspaces"] = [{ id: "ws1", name: "Team", alias: "team", members }];
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect((await app.request("/api/v1/assets/session-asset")).status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve));
        expect(log).not.toHaveBeenCalled();
        const res = await app.request("/api/v1/me");
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ code: "authorization_unavailable" });
        expect(warn.mock.calls.length).toBe(0);
        expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(TenancyUnavailableError));
        const message = log.mock.calls[0][0].message;
        expect(message).toContain("0.members.0.user_id (too_big)");
        expect(message).toContain("0.members.19.user_id (too_big), 4980 more");
        expect(message).not.toContain("private");
        expect(message.length).toBeLessThan(800);
      } finally {
        warn.mockRestore();
        log.mockRestore();
      }
    });

    test("a failed membership read fails only a request that needs it", async () => {
      const { answers, client } = fakeDirectory();
      const tenancy = new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() });
      await tenancy.enter(caller);
      answers["GET /api/workspaces"] = 503;
      const { scope } = await tenancy.enter(caller, { readAhead: true });
      await new Promise((resolve) => setTimeout(resolve));
      await expect(scope.members.find("ws1", "acc-will")).rejects.toBeInstanceOf(TenancyUnavailableError);
    });

    test("a deactivated workspace grants nothing and costs no permission check", async () => {
      const { calls, answers, client } = fakeDirectory();
      answers["GET /api/workspaces"] = [{
        id: "ws1", name: "Team", alias: "team", deleted_at: "2026-11-01T00:00:00Z",
        members: [{ user_id: "acc-will", role: "writer" }, { user_id: "acc-alice", role: "owner" }],
      }];
      const app = serve(new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm, memory: identityMemory() }));
      const res = await app.request("/api/v1/assets", { method: "POST" });
      expect(await res.json()).toEqual({ ok: false, reason: "not_found" });
      expect(calls).not.toContain("POST /api/permissions/check");
    });

    test("a 401 after the identity lookup forgets the cached user id", async () => {
      const { calls, answers, client } = fakeDirectory();
      const deps = { client, kv: new MemoryKeyValue(), realm, memory: identityMemory() };
      const tenancy = new DirectoryTenancy(deps);
      await tenancy.enter(caller);
      answers["GET /api/workspaces"] = 401;
      const { scope } = await tenancy.enter(caller);
      await expect(scope.members.listForCaller()).rejects.toBeInstanceOf(UnknownAccountError);
      expect(deps.memory.ids.size).toBe(0);
      expect(deps.kv.size).toBe(0);
      await tenancy.enter(caller);
      expect(calls.filter((call) => call === "GET /api/users/me")).toHaveLength(2);
    });

    test("an anonymous request makes no call and sees nothing", async () => {
      const { calls, client } = fakeDirectory();
      const { user, scope } = await new DirectoryTenancy({ client, kv: new MemoryKeyValue(), realm }).enter(null);
      expect(user).toBeNull();
      expect(await scope.members.listForCaller()).toEqual([]);
      expect(calls).toEqual([]);
    });
  });
}
