import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../types";
import type { UserCaller, VerifiedCaller } from "../auth/types";
import { TenancyUnavailableError, UnknownAccountError, type Tenancy, type TenancyAdmin } from "./port";
import { isApiRequest, problem, requestError } from "../errors";

export const TENANCY_RETRY_AFTER_SECONDS = 5;

const UNBOUND_API_PATHS = new Set(["/api/v1/health", "/api/v1/doc", "/api/v1/docs"]);

export function bindsCaller(path: string): boolean {
  return path.startsWith("/api/v1/") && !UNBOUND_API_PATHS.has(path);
}

/** A request with a body is decided after the body has arrived, which can take as long as its client likes. */
const hasNoBody = (method: string) => method === "GET" || method === "HEAD";

export async function enterCaller(c: Context<AppEnv>, caller: VerifiedCaller | null): Promise<void> {
  const { user, scope } = await c.get("directory").enter(caller, { readAhead: hasNoBody(c.req.method) });
  c.set("user", user);
  c.set("tenancy", scope);
}

export function tenancyMiddleware(tenancy: Tenancy) {
  return createMiddleware<AppEnv>(async (c, next) => {
    c.set("directory", tenancy);
    await enterCaller(c, bindsCaller(c.req.path) ? c.get("caller") : null);
    await next();
  });
}

export function requireTenancyAdmin(c: Context<AppEnv>, allow: "" | "GET, HEAD"): TenancyAdmin | Response {
  const { admin } = c.get("tenancy");
  if (admin) return admin;
  const user = c.get("user");
  c.header("Allow", user && !user.clientId ? allow : "");
  return user?.clientId
    ? problem(c, "not_for_service_clients", "A service client cannot manage workspaces or members")
    : problem(c, "managed_externally", "Workspaces and members are managed by an external directory");
}

export function tenancyErrorResponse(err: Error, c: Context<AppEnv>, api: boolean): Response | null {
  if (err instanceof UnknownAccountError) {
    return requestError(c, "unknown_account", "No directory user is linked to this identity", api);
  }
  if (err instanceof TenancyUnavailableError) {
    console.error(err);
    c.header("Retry-After", String(TENANCY_RETRY_AFTER_SECONDS));
    return requestError(c, "authorization_unavailable", "Authorization service unavailable", api);
  }
  return null;
}

if (import.meta.vitest) {
  const { test, expect, vi, describe } = import.meta.vitest;
  const { Hono } = await import("hono");
  const { withDetail } = await import("../errors.testing");
  const { BearerCredential } = await import("../auth/types");
  const { withServiceClients } = await import("./service-clients");

  const caller: UserCaller = { kind: "user", sub: "idp-1", credential: new BearerCredential("t0ken") };
  const stores = { find: vi.fn(), findMany: vi.fn(), list: vi.fn(), listForCaller: vi.fn() };
  const admin: TenancyAdmin = { workspaces: { ...stores, create: vi.fn(), delete: vi.fn() }, members: { ...stores, insert: vi.fn(), remove: vi.fn(), updateRole: vi.fn() } };

  function fakeTenancy(opts: { fail?: Error; admin?: TenancyAdmin | null } = {}) {
    return {
      enter: vi.fn(async (who: UserCaller | null) => {
        if (who && opts.fail) throw opts.fail;
        return {
          user: who ? { id: `dir-${who.sub}`, sub: who.sub } : null,
          scope: { workspaces: stores, members: stores, authorizer: { check: vi.fn() }, admin: opts.admin === undefined ? admin : opts.admin },
        };
      }),
    } satisfies Tenancy<UserCaller>;
  }

  function appWith(tenancy: Tenancy<UserCaller>) {
    const app = new Hono<AppEnv>();
    app.onError((err, c) => tenancyErrorResponse(err, c, isApiRequest(c.req.raw)) ?? c.text("unexpected", 500));
    app.use("*", async (c, next) => {
      c.set("caller", caller);
      await next();
    });
    app.use("*", tenancyMiddleware(withServiceClients(tenancy, { check: vi.fn() })));
    app.get("/api/v1/me", (c) => c.json({ user: c.get("user") }));
    app.get("/api/v1/health", (c) => c.json({ user: c.get("user") }));
    app.post("/api/v1/workspaces", (c) => {
      const granted = requireTenancyAdmin(c, "");
      return granted instanceof Response ? granted : c.json({ ok: true }, 201);
    });
    app.get("/files/:id", async (c) => {
      await enterCaller(c, c.get("caller"));
      return c.json({ user: c.get("user") });
    });
    return app;
  }

  describe("tenancyMiddleware", () => {
    test("binds the caller to the directory user on API routes", async () => {
      const tenancy = fakeTenancy();
      const res = await appWith(tenancy).request("/api/v1/me");
      expect(await res.json()).toEqual({ user: { id: "dir-idp-1", sub: "idp-1" } });
      expect(tenancy.enter).toHaveBeenCalledExactlyOnceWith(caller, { readAhead: true });
    });

    test("nothing is read ahead for a request that may carry a body", async () => {
      const tenancy = fakeTenancy();
      await appWith(tenancy).request("/api/v1/workspaces", { method: "POST" });
      expect(tenancy.enter).toHaveBeenCalledExactlyOnceWith(caller, { readAhead: false });
    });

    test("an identity the directory does not know answers 401 with a neutral message", async () => {
      const res = await appWith(fakeTenancy({ fail: new UnknownAccountError() })).request("/api/v1/me");
      expect(res.status).toBe(401);
      expect(res.headers.has("Retry-After")).toBe(false);
      const body = await res.json();
      expect(body).toEqual(withDetail("No directory user is linked to this identity", res.status));
      expect(body).toHaveProperty("code", "unknown_account");
    });

    test("an unreachable directory answers 503 with Retry-After", async () => {
      vi.spyOn(console, "error").mockImplementationOnce(() => {});
      const res = await appWith(fakeTenancy({ fail: new TenancyUnavailableError("down") })).request("/api/v1/me");
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("5");
      const body = await res.json();
      expect(body).toEqual(withDetail("Authorization service unavailable", res.status));
      expect(body).toHaveProperty("code", "authorization_unavailable");
    });

    test("health never enters the directory with the caller", async () => {
      const tenancy = fakeTenancy();
      const res = await appWith(tenancy).request("/api/v1/health");
      expect(await res.json()).toEqual({ user: null });
      expect(tenancy.enter).not.toHaveBeenCalledWith(caller);
    });

    test("a skipped route binds the caller only when it calls enterCaller", async () => {
      const tenancy = fakeTenancy();
      const res = await appWith(tenancy).request("/files/a1");
      expect(await res.json()).toEqual({ user: { id: "dir-idp-1", sub: "idp-1" } });
      expect(tenancy.enter.mock.calls.filter(([who]) => who === caller)).toHaveLength(1);
    });
  });

  describe("requireTenancyAdmin", () => {
    test("answers 405 when an external directory owns membership", async () => {
      const res = await appWith(fakeTenancy({ admin: null })).request("/api/v1/workspaces", { method: "POST" });
      expect(res.status).toBe(405);
      expect(await res.json()).toEqual(withDetail("Workspaces and members are managed by an external directory", 405, "managed_externally"));
    });

    test("passes the admin handle through for the local directory", async () => {
      expect((await appWith(fakeTenancy()).request("/api/v1/workspaces", { method: "POST" })).status).toBe(201);
    });
  });
}
