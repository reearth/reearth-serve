import { requestError } from "../errors";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../types";
import type { SessionStore } from "./repository";

// 16-char hex string (generated from UUID without hyphens)
const SESSION_ID_PATTERN = /^[0-9a-f]{16}$/;

/**
 * Session middleware for anonymous user tracking.
 *
 * It accepts an `X-Session-Id` only when the server issued it, which is when
 * the session store has it. A client cannot choose an ID of its own. Whoever
 * holds an issued ID can use it, so it is a secret of the client that got it.
 *
 * It only reads. A session exists to own what an anonymous caller uploads, so
 * `startSession` creates one for an upload that passed the checks on its
 * headers and caller, and returns it in the response header. A read, a probe
 * or an upload refused by those checks writes nothing.
 */
export function sessionMiddleware(sessions: SessionStore, ttlSeconds: number) {
  return createMiddleware<AppEnv>(async (c, next) => {
    c.set("sessionId", null);
    c.set("startSession", async () => {
      if (c.get("caller")) return null;
      const known = c.get("sessionId");
      if (known) return known;
      const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      const now = Date.now();
      await sessions.save({ id, createdAt: now, expiresAt: now + ttlSeconds * 1000 }, ttlSeconds);
      c.set("sessionId", id);
      c.header("X-Session-Id", id);
      return id;
    });
    if (c.get("caller")) return next();

    const claimed = c.req.header("X-Session-Id");
    if (claimed) {
      if (!SESSION_ID_PATTERN.test(claimed)) {
        return requestError(c, "invalid_session", "Invalid session ID format");
      }
      if (await sessions.find(claimed)) c.set("sessionId", claimed);
    }
    return next();
  });
}

if (import.meta.vitest) {
  const { test, expect, vi } = import.meta.vitest;
  const { Hono } = await import("hono");
  const { BearerCredential } = await import("../auth/types");

  type Session = import("./repository").Session;

  function mockSessions() {
    const store = new Map<string, Session>();
    return {
      store,
      save: vi.fn(async (s: Session) => { store.set(s.id, s); }),
      find: vi.fn(async (id: string) => store.get(id) ?? null),
    };
  }

  function createApp(sessions: ReturnType<typeof mockSessions>, authUser?: string) {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("caller", authUser ? { kind: "user", sub: authUser, credential: new BearerCredential("t") } : null);
      c.set("user", null);
      return next();
    });
    app.use("*", sessionMiddleware(sessions, 3600));
    app.get("/test", (c) => c.json({ sessionId: c.get("sessionId") }));
    app.post("/test", async (c) => c.json({ sessionId: await c.get("startSession")(), again: await c.get("startSession")() }));
    return app;
  }

  const ISSUED = "abcdef0123456789";
  const issued = () => {
    const sessions = mockSessions();
    sessions.store.set(ISSUED, { id: ISSUED, createdAt: Date.now(), expiresAt: Date.now() + 3600000 });
    return sessions;
  };

  test.each<[string, Record<string, string>]>([
    ["no X-Session-Id", {}],
    ["an X-Session-Id the server never issued", { "X-Session-Id": "1234567890abcdef" }],
  ])("a read with %s has no session and writes none", async (_, headers) => {
    const sessions = mockSessions();
    const res = await createApp(sessions).request("/test", { headers });
    expect(await res.json()).toEqual({ sessionId: null });
    expect(res.headers.get("X-Session-Id")).toBeNull();
    expect(sessions.save).not.toHaveBeenCalled();
  });

  test.each<[string, Record<string, string>]>([
    ["no X-Session-Id", {}],
    ["an X-Session-Id the server never issued", { "X-Session-Id": "1234567890abcdef" }],
  ])("starting a session with %s issues one, once, and returns it in the header", async (_, headers) => {
    const sessions = mockSessions();
    const res = await createApp(sessions).request("/test", { method: "POST", headers });
    const { sessionId, again } = await res.json() as { sessionId: string; again: string };
    expect(sessionId).toMatch(/^[0-9a-f]{16}$/);
    expect(sessionId).not.toBe("1234567890abcdef");
    expect(again).toBe(sessionId);
    expect(res.headers.get("X-Session-Id")).toBe(sessionId);
    expect([...sessions.store.keys()]).toEqual([sessionId]);
  });

  test("a session the server issued is reused, by a read and by an upload", async () => {
    const sessions = issued();
    const app = createApp(sessions);
    const headers = { "X-Session-Id": ISSUED };
    expect(await (await app.request("/test", { headers })).json()).toEqual({ sessionId: ISSUED });
    const upload = await app.request("/test", { method: "POST", headers });
    expect(await upload.json()).toEqual({ sessionId: ISSUED, again: ISSUED });
    expect(upload.headers.get("X-Session-Id")).toBeNull();
    expect(sessions.save).not.toHaveBeenCalled();
  });

  test("invalid X-Session-Id format (too short) → 401", async () => {
    const sessions = mockSessions();
    const app = createApp(sessions);
    const res = await app.request("/test", { headers: { "X-Session-Id": "abc" } });
    expect(res.status).toBe(401);
  });

  test("invalid X-Session-Id format (uppercase) → 401", async () => {
    const sessions = mockSessions();
    const app = createApp(sessions);
    const res = await app.request("/test", { headers: { "X-Session-Id": "ABCDEF0123456789" } });
    expect(res.status).toBe(401);
  });

  test("invalid X-Session-Id format (too long) → 401", async () => {
    const sessions = mockSessions();
    const app = createApp(sessions);
    const res = await app.request("/test", { headers: { "X-Session-Id": "abcdef0123456789extra" } });
    expect(res.status).toBe(401);
  });

  test("a signed-in caller has no session and cannot start one", async () => {
    const sessions = issued();
    const app = createApp(sessions, "user-1");
    const headers = { "X-Session-Id": ISSUED };
    expect(await (await app.request("/test", { headers })).json()).toEqual({ sessionId: null });
    expect(await (await app.request("/test", { method: "POST", headers })).json()).toEqual({ sessionId: null, again: null });
    expect(sessions.save).not.toHaveBeenCalled();
  });
}
