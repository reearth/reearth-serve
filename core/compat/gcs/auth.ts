import type { MiddlewareHandler } from "hono";
import { SignJWT, decodeJwt, decodeProtectedHeader, importJWK, jwtVerify, type JWTPayload } from "jose";
import type { ServicePrincipal } from "../../auth/types";
import type { CompatCredential, CredentialId } from "../model";
import type { CompatStore } from "../repository";
import { isSignedRequest, verifySignedUrl, type SignedUrlFailure } from "./signed-url";
import { gcsError, surfaceOf, type GcsErrorCode } from "./wire";

export type GcsEnv = { Variables: { service: ServicePrincipal; signedObjectPath?: string } };

export type CredentialLookup = Pick<CompatStore, "findCredential" | "findCredentialByEmail">;

export type TokenConfig = {
  apiOrigin: string;
  secret: string | undefined;
  now: number;
};

export const ACCESS_TOKEN_TTL_SECONDS = 3600;
const MAX_ASSERTION_LIFETIME_SECONDS = 3600;
const CLOCK_TOLERANCE_SECONDS = 60;
const ACCESS_TOKEN_TYPE = "compat-at";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const SELF_SIGNED_AUDIENCES = ["https://storage.googleapis.com/", "https://storage.googleapis.com"];

export type TokenGrant = { access_token: string; token_type: "Bearer"; expires_in: number };

export type TokenError = {
  error: "invalid_request" | "unsupported_grant_type" | "invalid_grant" | "invalid_scope" | "temporarily_unavailable" | "server_error";
  error_description: string;
};

const invalidGrant: TokenError = { error: "invalid_grant", error_description: "Invalid JWT assertion." };
const invalidScope: TokenError = { error: "invalid_scope", error_description: "The assertion grants no storage scope." };

/** What a token's OAuth scopes allow on storage, within its credential's role. */
export type TokenScope = "read" | "write";

export type BearerGrant = { credential: CompatCredential; scope: TokenScope };

const STORAGE_SCOPES = new Map<string, TokenScope>([
  ["https://www.googleapis.com/auth/devstorage.read_only", "read"],
  ["https://www.googleapis.com/auth/cloud-platform.read-only", "read"],
  ["https://www.googleapis.com/auth/devstorage.read_write", "write"],
  ["https://www.googleapis.com/auth/devstorage.full_control", "write"],
  ["https://www.googleapis.com/auth/cloud-platform", "write"],
]);

/**
 * The widest storage scope in a space-separated `scope` claim, or null when it
 * names none. No claim at all keeps the credential's role, as Google does for
 * an audience-bound self-signed JWT.
 */
function scopeOf(claim: unknown): TokenScope | null {
  if (claim === undefined) return "write";
  if (typeof claim !== "string") return null;
  const granted = claim.split(/\s+/).map((name) => STORAGE_SCOPES.get(name));
  if (granted.includes("write")) return "write";
  return granted.includes("read") ? "read" : null;
}

function isTokenScope(value: unknown): value is TokenScope {
  return value === "read" || value === "write";
}

function secretKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

function usable(credential: CompatCredential | null): credential is CompatCredential {
  return credential !== null && credential.revokedAt === null;
}

function withinLifetime(payload: JWTPayload, now: number): boolean {
  const { iat, exp } = payload;
  return typeof iat === "number" && typeof exp === "number"
    && iat <= Math.floor(now / 1000) + CLOCK_TOLERANCE_SECONDS
    && exp - iat <= MAX_ASSERTION_LIFETIME_SECONDS;
}

function claimsOf(token: string): { header: ReturnType<typeof decodeProtectedHeader>; payload: JWTPayload } | null {
  try {
    return { header: decodeProtectedHeader(token), payload: decodeJwt(token) };
  } catch {
    return null;
  }
}

async function verifiedByCredential(
  token: string,
  credential: CompatCredential,
  now: number,
  audience: string[] | undefined,
): Promise<JWTPayload | null> {
  try {
    const { payload } = await jwtVerify(token, await importJWK(credential.publicJwk, "RS256"), {
      algorithms: ["RS256"],
      issuer: credential.clientEmail,
      audience,
      requiredClaims: ["exp", "iat"],
      currentDate: new Date(now),
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    if (payload.sub !== undefined && payload.sub !== credential.clientEmail) return null;
    return withinLifetime(payload, now) ? payload : null;
  } catch {
    return null;
  }
}

/**
 * The OAuth 2.0 jwt-bearer grant (RFC 7523) at the key file's `token_uri`,
 * which is what the Go client sends (ADR-019 Spike results).
 */
export async function exchangeAssertion(
  store: CredentialLookup,
  form: { grantType: string | undefined; assertion: string | undefined },
  cfg: TokenConfig,
): Promise<{ ok: true; value: TokenGrant } | { ok: false; status: 400 | 503; value: TokenError }> {
  if (!form.grantType) {
    return { ok: false, status: 400, value: { error: "invalid_request", error_description: "grant_type is required" } };
  }
  if (form.grantType !== JWT_BEARER_GRANT) {
    return { ok: false, status: 400, value: { error: "unsupported_grant_type", error_description: `grant_type must be ${JWT_BEARER_GRANT}` } };
  }
  if (!form.assertion) {
    return { ok: false, status: 400, value: { error: "invalid_request", error_description: "assertion is required" } };
  }
  if (!cfg.secret) {
    return { ok: false, status: 503, value: { error: "temporarily_unavailable", error_description: "SIGNING_SECRET is not configured" } };
  }
  const claims = claimsOf(form.assertion);
  if (claims?.header.alg !== "RS256" || typeof claims.payload.iss !== "string") return { ok: false, status: 400, value: invalidGrant };
  const credential = await store.findCredentialByEmail(claims.payload.iss);
  if (!usable(credential)) return { ok: false, status: 400, value: invalidGrant };
  if (claims.header.kid !== undefined && claims.header.kid !== credential.id) return { ok: false, status: 400, value: invalidGrant };
  const verified = await verifiedByCredential(form.assertion, credential, cfg.now, [`${cfg.apiOrigin}/token`]);
  if (!verified) return { ok: false, status: 400, value: invalidGrant };
  const scope = scopeOf(verified.scope);
  if (!scope) return { ok: false, status: 400, value: invalidScope };

  const iat = Math.floor(cfg.now / 1000);
  const accessToken = await new SignJWT({ scope })
    .setProtectedHeader({ alg: "HS256", typ: ACCESS_TOKEN_TYPE })
    .setSubject(credential.id)
    .setAudience(cfg.apiOrigin)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ACCESS_TOKEN_TTL_SECONDS)
    .sign(secretKey(cfg.secret));
  return { ok: true, value: { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS } };
}

async function verifyAccessToken(store: CredentialLookup, token: string, cfg: TokenConfig): Promise<BearerGrant | null> {
  if (!cfg.secret) return null;
  try {
    const { payload } = await jwtVerify(token, secretKey(cfg.secret), {
      algorithms: ["HS256"],
      typ: ACCESS_TOKEN_TYPE,
      audience: cfg.apiOrigin,
      requiredClaims: ["sub", "exp"],
      currentDate: new Date(cfg.now),
    });
    const scope = payload.scope === undefined ? "write" : payload.scope;
    if (!isTokenScope(scope)) return null;
    const credential = await store.findCredential(payload.sub as CredentialId);
    return usable(credential) ? { credential, scope } : null;
  } catch {
    return null;
  }
}

/**
 * A self-signed JWT sent as the bearer, as other Google client versions do:
 * RS256 with `kid` the credential id, `iss` its email, and either an
 * audience naming this API or Google's, or no audience and a `scope` claim.
 */
async function verifySelfSigned(store: CredentialLookup, token: string, kid: string, cfg: TokenConfig): Promise<BearerGrant | null> {
  const credential = await store.findCredential(kid as CredentialId);
  if (!usable(credential)) return null;
  const payload = claimsOf(token)?.payload;
  if (!payload) return null;
  const audience = payload.aud === undefined ? undefined : [cfg.apiOrigin, `${cfg.apiOrigin}/`, ...SELF_SIGNED_AUDIENCES];
  if (!audience && typeof payload.scope !== "string") return null;
  const verified = await verifiedByCredential(token, credential, cfg.now, audience);
  const scope = verified && scopeOf(verified.scope);
  return scope ? { credential, scope } : null;
}

export async function verifyBearer(store: CredentialLookup, token: string, cfg: TokenConfig): Promise<BearerGrant | null> {
  const header = claimsOf(token)?.header;
  if (header?.alg === "HS256" && header.typ === ACCESS_TOKEN_TYPE) return verifyAccessToken(store, token, cfg);
  if (header?.alg === "RS256" && typeof header.kid === "string") return verifySelfSigned(store, token, header.kid, cfg);
  return null;
}

export function servicePrincipal(credential: CompatCredential, scope: TokenScope = "write"): ServicePrincipal {
  return {
    kind: "service",
    id: credential.id,
    grant: { projectId: credential.projectId, bucket: credential.bucket, role: scope === "read" ? "viewer" : credential.role },
    revokedAt: credential.revokedAt,
  };
}

export type GcsAuthConfig = Omit<TokenConfig, "now"> & { signedPathPrefix: string | null };

function signedUrlError(failure: SignedUrlFailure): [GcsErrorCode, string?] {
  switch (failure.reason) {
    case "malformed": return ["invalid", "Invalid signed URL."];
    case "not_yet_valid": return ["invalid", "The signed URL is not yet valid."];
    case "expired": return ["expired_token"];
    case "unknown_credential": return ["forbidden"];
    case "signature_mismatch": return ["signature_mismatch"];
    case "unsupported": return ["not_implemented", `Not implemented: signed ${failure.header}.`];
  }
}

export function gcsAuth(store: CredentialLookup, cfg: GcsAuthConfig): MiddlewareHandler<GcsEnv> {
  const apiHost = new URL(cfg.apiOrigin).host;
  return async (c, next) => {
    const url = new URL(c.req.url);
    if (isSignedRequest(url)) {
      const result = await verifySignedUrl(
        store,
        { method: c.req.method, url, headers: c.req.raw.headers },
        { apiHost, pathPrefix: cfg.signedPathPrefix, now: Date.now() },
      );
      if (!result.ok) return gcsError(surfaceOf(c.req.path), ...signedUrlError(result.failure));
      c.set("service", servicePrincipal(result.credential));
      c.set("signedObjectPath", result.objectPath);
      return next();
    }
    const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    const grant = bearer ? await verifyBearer(store, bearer, { ...cfg, now: Date.now() }) : null;
    if (!grant) return gcsError(surfaceOf(c.req.path), "unauthenticated");
    c.set("service", servicePrincipal(grant.credential, grant.scope));
    await next();
  };
}

if (import.meta.vitest) {
  const { test, expect, describe, beforeAll } = import.meta.vitest;
  const { importPKCS8 } = await import("jose");
  const { issueCredential } = await import("../credential");
  type BucketName = import("../model").BucketName;

  const API = "http://storage.example.test:8788";
  const NOW = 1_800_000_000_000;
  const cfg: TokenConfig = { apiOrigin: API, secret: "test-signing-secret", now: NOW };

  async function issued() {
    const { credential, keyFile } = await issueCredential({
      projectId: "p1", bucket: "media" as BucketName, role: "editor", label: null, createdBy: "u1", apiOrigin: API, now: 0,
    });
    const rows = new Map([[credential.id, credential]]);
    const store: CredentialLookup = {
      findCredential: async (id) => rows.get(id) ?? null,
      findCredentialByEmail: async (email) => [...rows.values()].find((c) => c.clientEmail === email) ?? null,
    };
    const revoke = () => rows.set(credential.id, { ...credential, revokedAt: NOW });
    return { credential, keyFile, store, revoke };
  }

  type Claims = { iss?: string; sub?: string; aud?: string; scope?: string; iat?: number | null; exp?: number };

  const TEN_YEARS = 10 * 365 * 24 * 3600;

  async function sign(privateKeyPem: string, kid: string, claims: Claims): Promise<string> {
    const now = Math.floor(NOW / 1000);
    const jwt = new SignJWT({ ...(claims.scope ? { scope: claims.scope } : {}), ...(claims.sub ? { sub: claims.sub } : {}) })
      .setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
      .setIssuer(claims.iss ?? "");
    if (claims.iat !== null) jwt.setIssuedAt(claims.iat ?? now);
    return jwt
      .setExpirationTime(claims.exp ?? now + 3600)
      .setAudience(claims.aud ?? `${API}/token`)
      .sign(await importPKCS8(privateKeyPem, "RS256"));
  }

  async function assertion(k: Awaited<ReturnType<typeof issued>>, claims: Claims = {}, key = k.keyFile.private_key) {
    return sign(key, k.keyFile.private_key_id, { iss: k.keyFile.client_email, ...claims });
  }

  const grant = (a: string) => ({ grantType: JWT_BEARER_GRANT, assertion: a });

  const READ_ONLY = "https://www.googleapis.com/auth/devstorage.read_only";
  const CLOUD_READ_ONLY = "https://www.googleapis.com/auth/cloud-platform.read-only";
  const READ_WRITE = "https://www.googleapis.com/auth/devstorage.read_write";
  const FULL_CONTROL = "https://www.googleapis.com/auth/devstorage.full_control";

  describe("exchangeAssertion", () => {
    test("a valid assertion buys an access token that verifies to the same credential", async () => {
      const k = await issued();
      const res = await exchangeAssertion(k.store, grant(await assertion(k)), cfg);
      if (!res.ok) throw new Error(res.value.error);
      expect(res.value).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
      expect(decodeJwt(res.value.access_token)).toEqual({ scope: "write", sub: k.credential.id, aud: API, iat: NOW / 1000, exp: NOW / 1000 + 3600 });
      expect(await verifyBearer(k.store, res.value.access_token, cfg)).toEqual({ credential: k.credential, scope: "write" });
    });

    describe("with one key", () => {
    let k: Awaited<ReturnType<typeof issued>>;
    beforeAll(async () => {
      k = await issued();
    }, 60_000);

    test.each<[string, TokenScope]>([
      [READ_ONLY, "read"],
      [CLOUD_READ_ONLY, "read"],
      [READ_WRITE, "write"],
      [FULL_CONTROL, "write"],
      ["https://www.googleapis.com/auth/cloud-platform", "write"],
      [`${READ_ONLY} ${READ_WRITE}`, "write"],
      [`https://www.googleapis.com/auth/userinfo.email ${READ_ONLY}`, "read"],
    ])("an assertion scoped %s buys a %s access token", async (scope, want) => {
      const res = await exchangeAssertion(k.store, grant(await assertion(k, { scope })), cfg);
      if (!res.ok) throw new Error(res.value.error);
      expect(await verifyBearer(k.store, res.value.access_token, cfg)).toEqual({ credential: k.credential, scope: want });
    });

    test.each([
      "https://www.googleapis.com/auth/userinfo.email",
      "devstorage.read_only",
      "constructor",
    ])("an assertion scoped %s, which names no storage scope, is invalid_scope", async (scope) => {
      expect(await exchangeAssertion(k.store, grant(await assertion(k, { scope })), cfg))
        .toEqual({ ok: false, status: 400, value: invalidScope });
    });
    });

    test("an iat a little ahead, inside the clock tolerance, is accepted", async () => {
      const k = await issued();
      const a = await assertion(k, { iat: NOW / 1000 + 60, exp: NOW / 1000 + 60 + 3600 });
      expect((await exchangeAssertion(k.store, grant(a), cfg)).ok).toBe(true);
    });

    test.each<[string, (k: Awaited<ReturnType<typeof issued>>) => Promise<string>]>([
      ["an expired assertion", (k) => assertion(k, { iat: NOW / 1000 - 7200, exp: NOW / 1000 - 3600 })],
      ["a wrong audience", (k) => assertion(k, { aud: "https://oauth2.googleapis.com/token" })],
      ["a lifetime over one hour", (k) => assertion(k, { exp: NOW / 1000 + 3601 })],
      ["an iat ten years ahead with a one hour lifetime", (k) => assertion(k, { iat: NOW / 1000 + TEN_YEARS, exp: NOW / 1000 + TEN_YEARS + 3600 })],
      ["an iat past the clock tolerance", (k) => assertion(k, { iat: NOW / 1000 + 61, exp: NOW / 1000 + 61 + 3600 })],
      ["no iat", (k) => assertion(k, { iat: null })],
      ["a sub other than the email", (k) => assertion(k, { sub: "someone@else.test" })],
      ["an unknown email", (k) => assertion(k, { iss: "nobody@storage.example.test" })],
      ["another credential's key", async (k) => assertion(k, {}, (await issued()).keyFile.private_key)],
    ])("%s is invalid_grant", async (_, make) => {
      const k = await issued();
      expect(await exchangeAssertion(k.store, grant(await make(k)), cfg)).toEqual({ ok: false, status: 400, value: invalidGrant });
    });

    test("a revoked credential is invalid_grant", async () => {
      const k = await issued();
      const a = await assertion(k);
      k.revoke();
      expect(await exchangeAssertion(k.store, grant(a), cfg)).toEqual({ ok: false, status: 400, value: invalidGrant });
    });

    test("a missing grant_type is invalid_request and another grant_type is unsupported_grant_type (RFC 6749 §5.2)", async () => {
      const k = await issued();
      const a = await assertion(k);
      for (const grantType of [undefined, ""]) {
        expect(await exchangeAssertion(k.store, { grantType, assertion: a }, cfg))
          .toMatchObject({ ok: false, status: 400, value: { error: "invalid_request" } });
      }
      expect(await exchangeAssertion(k.store, { grantType: "client_credentials", assertion: a }, cfg))
        .toMatchObject({ ok: false, status: 400, value: { error: "unsupported_grant_type" } });
    });

    test("a malformed request is refused before any lookup", async () => {
      const k = await issued();
      expect(await exchangeAssertion(k.store, { grantType: JWT_BEARER_GRANT, assertion: "not.a.jwt" }, cfg))
        .toEqual({ ok: false, status: 400, value: invalidGrant });
      expect(await exchangeAssertion(k.store, { grantType: JWT_BEARER_GRANT, assertion: undefined }, cfg))
        .toMatchObject({ ok: false, value: { error: "invalid_request" } });
    });

    test("without a signing secret the endpoint is unavailable", async () => {
      const k = await issued();
      expect(await exchangeAssertion(k.store, grant(await assertion(k)), { ...cfg, secret: undefined }))
        .toMatchObject({ ok: false, status: 503, value: { error: "temporarily_unavailable" } });
    });
  });

  describe("verifyBearer", () => {
    async function accessToken(k: Awaited<ReturnType<typeof issued>>, at = cfg, scope?: string) {
      const res = await exchangeAssertion(k.store, grant(await assertion(k, { iat: at.now / 1000, exp: at.now / 1000 + 3600, scope })), at);
      if (!res.ok) throw new Error(res.value.error);
      return res.value.access_token;
    }

    test("a revoked credential's cached access token stops working at once", async () => {
      const k = await issued();
      const token = await accessToken(k);
      k.revoke();
      expect(await verifyBearer(k.store, token, cfg)).toBeNull();
    });

    test("an expired access token, another secret or another API origin is refused", async () => {
      const k = await issued();
      const token = await accessToken(k);
      expect(await verifyBearer(k.store, token, { ...cfg, now: NOW + 3601_000 })).toBeNull();
      expect(await verifyBearer(k.store, token, { ...cfg, secret: "another-secret" })).toBeNull();
      expect(await verifyBearer(k.store, token, { ...cfg, apiOrigin: "http://other.test" })).toBeNull();
    });

    test("a self-signed JWT with kid the credential id is accepted for this API, Google's audience, or a scope", async () => {
      const k = await issued();
      for (const claims of [{ aud: API }, { aud: `${API}/` }, { aud: "https://storage.googleapis.com/" }]) {
        expect(await verifyBearer(k.store, await assertion(k, claims), cfg)).toEqual({ credential: k.credential, scope: "write" });
      }
      expect(await verifyBearer(k.store, await audienceFree(k, FULL_CONTROL), cfg)).toEqual({ credential: k.credential, scope: "write" });
    });

    async function audienceFree(k: Awaited<ReturnType<typeof issued>>, scope: string) {
      return new SignJWT({ scope })
        .setProtectedHeader({ alg: "RS256", kid: k.credential.id })
        .setIssuer(k.credential.clientEmail).setSubject(k.credential.clientEmail)
        .setIssuedAt(NOW / 1000).setExpirationTime(NOW / 1000 + 3600)
        .sign(await importPKCS8(k.keyFile.private_key, "RS256"));
    }

    test("a self-signed JWT carries its scope, with or without an audience, and one naming no storage scope is refused", async () => {
      const k = await issued();
      expect(await verifyBearer(k.store, await audienceFree(k, READ_ONLY), cfg)).toEqual({ credential: k.credential, scope: "read" });
      expect(await verifyBearer(k.store, await assertion(k, { aud: API, scope: CLOUD_READ_ONLY }), cfg)).toEqual({ credential: k.credential, scope: "read" });
      expect(await verifyBearer(k.store, await audienceFree(k, "https://www.googleapis.com/auth/userinfo.email"), cfg)).toBeNull();
      expect(await verifyBearer(k.store, await assertion(k, { aud: API, scope: "https://www.googleapis.com/auth/userinfo.email" }), cfg)).toBeNull();
    });

    test("an access token whose scope claim is not one we mint is refused, and one without a scope claim keeps the role", async () => {
      const k = await issued();
      const mint = (claims: Record<string, unknown>) => new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256", typ: ACCESS_TOKEN_TYPE }).setSubject(k.credential.id)
        .setAudience(API).setIssuedAt(NOW / 1000).setExpirationTime(NOW / 1000 + 60).sign(secretKey(cfg.secret!));
      expect(await verifyBearer(k.store, await mint({}), cfg)).toEqual({ credential: k.credential, scope: "write" });
      for (const scope of [READ_ONLY, "admin", 1, null]) {
        expect(await verifyBearer(k.store, await mint({ scope }), cfg)).toBeNull();
      }
    });

    test("an access token's scope claim cannot be edited without breaking its signature", async () => {
      const k = await issued();
      const token = await accessToken(k, cfg, READ_ONLY);
      const [header, , signature] = token.split(".");
      const widened = btoa(JSON.stringify({ ...decodeJwt(token), scope: "write" })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
      expect(await verifyBearer(k.store, `${header}.${widened}.${signature}`, cfg)).toBeNull();
      expect(await verifyBearer(k.store, token, cfg)).toEqual({ credential: k.credential, scope: "read" });
    });

    test("a self-signed JWT is refused when expired, issued ahead, without iat, for another audience, under another key, revoked, or for an unknown kid", async () => {
      const k = await issued();
      const other = await issued();
      expect(await verifyBearer(k.store, await assertion(k, { aud: API, iat: NOW / 1000 - 7200, exp: NOW / 1000 - 3600 }), cfg)).toBeNull();
      expect(await verifyBearer(k.store, await assertion(k, { aud: API, iat: NOW / 1000 + TEN_YEARS, exp: NOW / 1000 + TEN_YEARS + 3600 }), cfg)).toBeNull();
      expect(await verifyBearer(k.store, await assertion(k, { aud: API, iat: null }), cfg)).toBeNull();
      expect(await verifyBearer(k.store, await assertion(k, { aud: "https://elsewhere.test" }), cfg)).toBeNull();
      expect(await verifyBearer(k.store, await assertion(k, { aud: API }, other.keyFile.private_key), cfg)).toBeNull();
      expect(await verifyBearer(k.store, await sign(other.keyFile.private_key, other.credential.id, { iss: other.credential.clientEmail, aud: API }), cfg)).toBeNull();
      const valid = await assertion(k, { aud: API });
      k.revoke();
      expect(await verifyBearer(k.store, valid, cfg)).toBeNull();
    });

    test("anything else is refused", async () => {
      const k = await issued();
      expect(await verifyBearer(k.store, "opaque", cfg)).toBeNull();
      const unsignedType = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject(k.credential.id)
        .setAudience(API).setExpirationTime(NOW / 1000 + 60).sign(secretKey(cfg.secret!));
      expect(await verifyBearer(k.store, unsignedType, cfg)).toBeNull();
    });
  });

  test("the service principal carries the credential's project, bucket and role, narrowed to viewer by a read scope", async () => {
    const { credential } = await issued();
    expect(servicePrincipal(credential)).toEqual({
      kind: "service", id: credential.id, grant: { projectId: "p1", bucket: "media", role: "editor" }, revokedAt: null,
    });
    expect(servicePrincipal(credential, "write").grant.role).toBe("editor");
    expect(servicePrincipal(credential, "read").grant.role).toBe("viewer");
  });
}
