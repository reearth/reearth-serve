import { requestError } from "../errors";
import { createMiddleware } from "hono/factory";
import { jwtVerify, type JWTPayload, type JWTVerifyGetKey, type JSONWebKeySet } from "jose";
import type { AppEnv } from "../types";
import { BearerCredential, type CallerEmail, type ServiceClient, type ServiceClients, type VerifiedCaller } from "./types";
import type { KeyValue } from "../kv/port";
import { resolveJWKS } from "./jwks";
import { holderOf } from "./service-clients";

export { resolveJWKS, resetJWKSCache } from "./jwks";

/**
 * Provider-independent authentication configuration. The composition root
 * translates environment variables and bindings into this shape (ADR-012 §1);
 * the middleware itself never reads `Env`.
 */
export interface AuthConfig {
  issuer?: string;
  audience?: string;
  /** Cross-isolate JWKS cache. Optional — the in-isolate cache always applies. */
  jwksCache?: KeyValue;
  /** JWKS cache TTL in seconds (default: 3600) */
  jwksCacheTtlSeconds?: number;
  /** Keeps a key refresh running after its request ends (Workers). */
  waitUntil?: (work: Promise<unknown>) => void;
  serviceClients?: ServiceClients;
  /** Override JWKS resolution (for testing) */
  jwks?: JWTVerifyGetKey;
}

type Verification =
  | { ok: true; caller: VerifiedCaller }
  | { ok: false; reason: "no_subject" | "invalid" };

async function verify(token: string, config: AuthConfig & { issuer: string }): Promise<Verification> {
  try {
    const jwks = config.jwks ?? await resolveJWKS(config.issuer, {
      cache: config.jwksCache, ttlSeconds: config.jwksCacheTtlSeconds, waitUntil: config.waitUntil,
    });
    const { payload } = await jwtVerify(token, jwks, {
      issuer: config.issuer,
      requiredClaims: ["exp"],
      ...(config.audience && { audience: config.audience }),
    });
    const { sub } = payload;
    if (typeof sub !== "string" || sub === "") return { ok: false, reason: "no_subject" };
    const holder = holderOf({ ...payload, sub }, config.serviceClients ?? new Map());
    if (holder.kind === "refused") return { ok: false, reason: "invalid" };
    if (holder.kind === "service") return { ok: true, caller: holder };
    return {
      ok: true,
      caller: {
        kind: "user",
        sub,
        email: emailOf(payload),
        name: typeof payload.name === "string" ? payload.name : undefined,
        credential: new BearerCredential(token),
      },
    };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/** Only the boolean `true` counts as verified, which is the type OpenID Connect gives the claim. */
function emailOf({ email, email_verified }: JWTPayload): CallerEmail | undefined {
  return typeof email === "string" ? { address: email, verified: email_verified === true } : undefined;
}

/**
 * Verify an OIDC access token the way the middleware does. Null for any
 * failure, a JWKS fetch failure included, and always null when no issuer is
 * configured. `/files` calls it itself, because the middleware skips that
 * path (ADR-014 §5).
 */
export async function verifyAccessToken(token: string, config: AuthConfig): Promise<VerifiedCaller | null> {
  const issuer = config.issuer;
  if (!issuer) return null;
  const result = await verify(token, { ...config, issuer });
  return result.ok ? result.caller : null;
}

/**
 * JWT authentication middleware.
 *
 * - If Authorization header is present, validates the JWT. Invalid tokens → 401.
 */
export function authMiddleware(config: AuthConfig) {
  const issuer = config.issuer;

  return createMiddleware<AppEnv>(async (c, next) => {
    // No OIDC configured — everything is demo mode
    if (!issuer) {
      c.set("caller", null);
      return next();
    }

    const authHeader = c.req.header("Authorization");
    if (!authHeader) {
      c.set("caller", null);
      return next();
    }

    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return requestError(c, "invalid_token", "Invalid Authorization header format. Expected: Bearer <token>");
    }

    const result = await verify(match[1], { ...config, issuer });
    if (!result.ok) {
      return requestError(c, "invalid_token", result.reason === "no_subject" ? "Token has no subject" : "Invalid or expired token");
    }
    c.set("caller", result.caller);
    return next();
  });
}

if (import.meta.vitest) {
  const { test, expect, describe, beforeAll, beforeEach, vi } = import.meta.vitest;
  const { Hono } = await import("hono");
  const { withDetail } = await import("../errors.testing");
  const { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } = await import("jose");
  const { resetJWKSCache } = await import("./jwks");

  const TEST_ISSUER = "https://test-issuer.example.com/";
  const TEST_AUDIENCE = "test-audience";

  let privateKey: CryptoKey;
  let localJWKS: JWTVerifyGetKey;

  beforeAll(async () => {
    const kp = await generateKeyPair("RS256");
    privateKey = kp.privateKey as CryptoKey;
    const pub = await exportJWK(kp.publicKey);
    const jwksJson: JSONWebKeySet = { keys: [{ ...pub, kid: "test-key", alg: "RS256" }] };
    localJWKS = createLocalJWKSet(jwksJson);
  });

  beforeEach(() => {
    resetJWKSCache();
  });

  function buildToken(overrides: {
    sub?: string;
    email?: string;
    name?: string;
    issuer?: string;
    audience?: string;
    expiresIn?: string;
  } = {}) {
    return new SignJWT({
      sub: overrides.sub ?? "user-1",
      email: overrides.email ?? "test@example.com",
      name: overrides.name ?? "Test User",
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(overrides.issuer ?? TEST_ISSUER)
      .setAudience(overrides.audience ?? TEST_AUDIENCE)
      .setExpirationTime(overrides.expiresIn ?? "1h")
      .setIssuedAt()
      .sign(privateKey);
  }

  function createTestApp(opts: AuthConfig) {
    const app = new Hono<AppEnv>();
    app.use("*", authMiddleware(opts));
    app.get("/test", (c) => c.json({ caller: c.get("caller") }));
    return app;
  }

  test("no OIDC configured → demo mode (caller=null)", async () => {
    const app = createTestApp({});
    const res = await app.request("/test");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ caller: null });
  });

  test("no Authorization header → demo mode (caller=null)", async () => {
    const app = createTestApp({ issuer: TEST_ISSUER, jwks: localJWKS });
    const res = await app.request("/test");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ caller: null });
  });

  test("valid token → caller set, with the token redacted", async () => {
    const app = createTestApp({
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      jwks: localJWKS,
    });
    const token = await buildToken();
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(token);
    expect(JSON.parse(text)).toEqual({
      caller: { kind: "user", sub: "user-1", email: { address: "test@example.com", verified: false }, name: "Test User", credential: "[redacted]" },
    });
  });

  test.each<[string, Record<string, unknown>]>([
    ["no sub", {}],
    ["an empty sub", { sub: "" }],
    ["a numeric sub", { sub: 42 }],
  ])("a verified token with %s → 401", async (_, claims) => {
    const app = createTestApp({ issuer: TEST_ISSUER, audience: TEST_AUDIENCE, jwks: localJWKS });
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(TEST_ISSUER)
      .setAudience(TEST_AUDIENCE)
      .setExpirationTime("1h")
      .sign(privateKey);
    const res = await app.request("/test", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });

  test.each<[string, Record<string, unknown>, unknown]>([
    ["no email_verified", { email: "a@example.com" }, { address: "a@example.com", verified: false }],
    ["email_verified false", { email: "a@example.com", email_verified: false }, { address: "a@example.com", verified: false }],
    ["email_verified true", { email: "a@example.com", email_verified: true }, { address: "a@example.com", verified: true }],
    ['the string "true"', { email: "a@example.com", email_verified: "true" }, { address: "a@example.com", verified: false }],
    ["the number 1", { email: "a@example.com", email_verified: 1 }, { address: "a@example.com", verified: false }],
    ["a verified email that is not a string", { email: ["a@example.com"], email_verified: true }, undefined],
    ["email_verified without an email", { email_verified: true }, undefined],
  ])("a token with %s", async (_, claims, email) => {
    const token = await new SignJWT({ sub: "user-1", ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(TEST_ISSUER).setExpirationTime("1h").sign(privateKey);
    const caller = await verifyAccessToken(token, { issuer: TEST_ISSUER, jwks: localJWKS });
    expect(caller).toMatchObject({ kind: "user", sub: "user-1" });
    expect(caller).toHaveProperty("email", email);
  });

  test("a name that is not a string is dropped", async () => {
    const token = await new SignJWT({ sub: "user-1", name: { first: "A" } })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(TEST_ISSUER).setExpirationTime("1h").sign(privateKey);
    expect(await verifyAccessToken(token, { issuer: TEST_ISSUER, jwks: localJWKS })).toHaveProperty("name", undefined);
  });

  test("expired token → 401", async () => {
    const app = createTestApp({
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      jwks: localJWKS,
    });
    const token = await buildToken({ expiresIn: "-1s" });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });

  test("wrong audience → 401", async () => {
    const app = createTestApp({
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      jwks: localJWKS,
    });
    const token = await buildToken({ audience: "wrong-audience" });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });

  test("wrong issuer → 401", async () => {
    const app = createTestApp({
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      jwks: localJWKS,
    });
    const token = await buildToken({ issuer: "https://wrong-issuer.example.com/" });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });

  test("invalid header format → 401", async () => {
    const app = createTestApp({
      issuer: TEST_ISSUER,
      jwks: localJWKS,
    });
    const res = await app.request("/test", {
      headers: { Authorization: "Basic abc123" },
    });
    expect(res.status).toBe(401);
  });

  test("garbage token → 401", async () => {
    const app = createTestApp({
      issuer: TEST_ISSUER,
      jwks: localJWKS,
    });
    const res = await app.request("/test", {
      headers: { Authorization: "Bearer not-a-real-jwt" },
    });
    expect(res.status).toBe(401);
  });

  test("no audience configured → accepts any audience", async () => {
    const app = createTestApp({
      issuer: TEST_ISSUER,
      jwks: localJWKS,
    });
    const token = await buildToken({ audience: "anything" });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });

  test("the middleware keeps its distinct 401 messages", async () => {
    const app = createTestApp({ issuer: TEST_ISSUER, jwks: localJWKS });
    const noSub = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(TEST_ISSUER).setExpirationTime("1h").sign(privateKey);
    for (const authorization of [`Bearer ${noSub}`, "Bearer nope", "Basic abc"]) {
      const res = await app.request("/api/v1/me", { headers: { Authorization: authorization } });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body).toEqual(withDetail(expect.any(String), res.status));
      expect(body).toHaveProperty("code", "invalid_token");
    }
    const bodyOf = async (authorization: string) =>
      (await app.request("/test", { headers: { Authorization: authorization } })).json();
    expect(await bodyOf(`Bearer ${noSub}`)).toEqual({ error: "Token has no subject" });
    expect(await bodyOf("Bearer nope")).toEqual({ error: "Invalid or expired token" });
    expect(await bodyOf("Basic abc")).toEqual({ error: "Invalid Authorization header format. Expected: Bearer <token>" });
  });

  describe("a deployment that lists service clients", () => {
    const client: ServiceClient = { id: "svc-a", sub: "svc-a@clients", workspaces: ["ws1"], role: "editor" };
    const config = () => ({ issuer: TEST_ISSUER, jwks: localJWKS, serviceClients: new Map([[client.id, client]]) });
    const sign = (claims: Record<string, unknown>) => new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(TEST_ISSUER).setExpirationTime("1h").sign(privateKey);

    test.each<[string, Record<string, unknown>]>([
      ["azp", { sub: "svc-a@clients", azp: "svc-a" }],
      ["client_id, without azp", { sub: "svc-a@clients", client_id: "svc-a" }],
      ["azp, with another client_id", { sub: "svc-a@clients", azp: "svc-a", client_id: "web" }],
    ])("a token that names a listed client in %s is that client's", async (_, claims) => {
      expect(await verifyAccessToken(await sign(claims), config())).toEqual({ kind: "service", client });
    });

    test.each<[string, Record<string, unknown>]>([
      ["names no client", { sub: "user-1" }],
      ["names a client that is not listed", { sub: "user-1", azp: "web" }],
      ["names a listed client only in client_id, beside azp", { sub: "user-1", azp: "web", client_id: "svc-a" }],
      ["names what every object has", { sub: "user-1", azp: "constructor" }],
      ["has the listed client's subject, from another client", { sub: "svc-a@clients", azp: "web" }],
    ])("a token that %s is a user's", async (_, claims) => {
      expect(await verifyAccessToken(await sign(claims), config())).toMatchObject({ kind: "user", sub: claims.sub });
    });

    test.each<[string, Record<string, unknown>]>([
      ["a person's token from a listed client", { sub: "user-1", azp: "svc-a" }],
      ["an azp that is a list", { sub: "svc-a@clients", azp: ["svc-a"] }],
      ["an azp that is null, beside a listed client_id", { sub: "svc-a@clients", azp: null, client_id: "svc-a" }],
      ["a client_id that is a number", { sub: "user-1", client_id: 1 }],
      ["a subject in the form of a service's user id", { sub: "service:svc-a", azp: "web" }],
    ])("%s is refused", async (_, claims) => {
      const token = await sign(claims);
      expect(await verifyAccessToken(token, config())).toBeNull();
      const res = await createTestApp(config()).request("/test", { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Invalid or expired token" });
    });

    test("without the setting the same tokens are users' tokens", async () => {
      for (const claims of [{ sub: "svc-a@clients", azp: "svc-a" }, { sub: "user-1", azp: ["svc-a"] }, { sub: "service:svc-a" }]) {
        for (const serviceClients of [undefined, new Map<string, ServiceClient>()]) {
          expect(await verifyAccessToken(await sign(claims), { ...config(), serviceClients })).toMatchObject({ kind: "user", sub: claims.sub });
        }
      }
    });
  });

  test("verifyAccessToken returns the caller for a valid token and null for anything else", async () => {
    const config = { issuer: TEST_ISSUER, audience: TEST_AUDIENCE, jwks: localJWKS };
    const caller = await verifyAccessToken(await buildToken(), config);
    expect(caller).toMatchObject({ kind: "user", sub: "user-1", email: { address: "test@example.com", verified: false } });
    expect(await verifyAccessToken("not-a-jwt", config)).toBeNull();
    expect(await verifyAccessToken(await buildToken({ expiresIn: "-1s" }), config)).toBeNull();
    expect(await verifyAccessToken(await buildToken(), {})).toBeNull();
    const unreachable = vi.fn(async () => { throw new Error("JWKS fetch failed"); });
    expect(await verifyAccessToken(await buildToken(), { ...config, jwks: unreachable as unknown as JWTVerifyGetKey })).toBeNull();
    expect(unreachable).toHaveBeenCalled();
  });
}
