import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import type { AppEnv } from "../types";
import { authMiddleware, resetJWKSCache } from "./middleware";

const ISSUER = "https://issuer.example.com/";
const KEYS_URL = `${ISSUER}keys`;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 0, 1);

interface TestKey { kid: string; privateKey: CryptoKey; jwk: JWK }

let keyA: TestKey;
let keyB: TestKey;
let published: () => Response;
let keyFetches: number;
let cache: MemoryKeyValue;

async function makeKey(kid: string): Promise<TestKey> {
  const pair = await generateKeyPair("RS256");
  return { kid, privateKey: pair.privateKey as CryptoKey, jwk: { ...(await exportJWK(pair.publicKey)), kid, alg: "RS256" } };
}

function publish(...keys: TestKey[]): void {
  published = () => Response.json({ keys: keys.map((k) => k.jwk) });
}

function outage(): void {
  published = () => new Response("unavailable", { status: 503 });
}

function token(key: TestKey, claims: { exp?: boolean } = {}): Promise<string> {
  const jwt = new SignJWT({ sub: "user-1" }).setProtectedHeader({ alg: "RS256", kid: key.kid }).setIssuer(ISSUER).setIssuedAt();
  if (claims.exp !== false) jwt.setExpirationTime("1h");
  return jwt.sign(key.privateKey);
}

async function signIn(key: TestKey, claims?: { exp?: boolean }): Promise<number> {
  const app = new Hono<AppEnv>();
  app.use("*", authMiddleware({ issuer: ISSUER, jwksCache: cache }));
  app.get("/", (c) => c.body(null, 204));
  return (await app.request("/", { headers: { Authorization: `Bearer ${await token(key, claims)}` } })).status;
}

/** A new process or isolate: the shared cache stays, the memory does not. */
const restart = resetJWKSCache;

beforeAll(async () => {
  keyA = await makeKey("a");
  keyB = await makeKey("b");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  resetJWKSCache();
  cache = new MemoryKeyValue();
  keyFetches = 0;
  publish(keyA);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
    if (String(input) === KEYS_URL) {
      keyFetches++;
      return published();
    }
    return Response.json({ issuer: ISSUER, jwks_uri: KEYS_URL });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a key the provider withdrew stops working one hour after the keys were fetched, across restarts", async () => {
  expect(await signIn(keyA)).toBe(204);
  publish(keyB);

  vi.setSystemTime(START + 55 * MINUTE);
  restart();
  expect(await signIn(keyA)).toBe(204);

  vi.setSystemTime(START + 61 * MINUTE);
  expect(await signIn(keyA)).toBe(401);
  expect(await signIn(keyB)).toBe(204);
});

test("a token signed with a new key is accepted before the cached keys expire, and the replaced key stops", async () => {
  expect(await signIn(keyA)).toBe(204);
  publish(keyB);

  vi.setSystemTime(START + 2 * MINUTE);
  expect(await signIn(keyB)).toBe(204);
  expect(await signIn(keyA)).toBe(401);
});

test("unknown key ids cause at most one key fetch a minute, also across restarts", async () => {
  expect(await signIn(keyA)).toBe(204);
  expect(keyFetches).toBe(1);

  vi.setSystemTime(START + 5 * MINUTE);
  for (let i = 0; i < 20; i++) {
    expect(await signIn({ ...keyB, kid: `unknown-${i}` })).toBe(401);
  }
  expect(keyFetches).toBe(2);

  restart();
  expect(await signIn({ ...keyB, kid: "unknown-after-restart" })).toBe(401);
  expect(keyFetches).toBe(2);
  expect(await signIn(keyA)).toBe(204);
});

test("a refresh for an unknown key id that fails leaves the known keys working", async () => {
  expect(await signIn(keyA)).toBe(204);
  outage();
  vi.setSystemTime(START + 5 * MINUTE);
  expect(await signIn(keyB)).toBe(401);
  expect(await signIn(keyA)).toBe(204);
});

test("sign-in keeps working through a provider outage, for a day at most, and asks once a minute", async () => {
  expect(await signIn(keyA)).toBe(204);
  outage();

  vi.setSystemTime(START + 2 * HOUR);
  expect(await signIn(keyA)).toBe(204);
  expect(await signIn(keyA)).toBe(204);
  expect(keyFetches).toBe(2);
  restart();
  expect(await signIn(keyA)).toBe(204);

  vi.setSystemTime(START + 25 * HOUR);
  expect(await signIn(keyA)).toBe(401);
});

test.each([
  ["an empty object", {}],
  ["no keys", { keys: [] }],
  ["keys without key material", { keys: [{ kty: "RSA", kid: "a" }] }],
  ["a symmetric key", { keys: [{ kty: "oct", k: "c2VjcmV0", kid: "a" }] }],
])("a key response with %s is not kept", async (_name, body) => {
  published = () => Response.json(body);
  expect(await signIn(keyA)).toBe(401);

  publish(keyA);
  expect(await signIn(keyA)).toBe(204);

  published = () => Response.json(body);
  vi.setSystemTime(START + 2 * HOUR);
  expect(await signIn(keyA)).toBe(204);
  restart();
  expect(await signIn(keyA)).toBe(204);
});

test("a shared cache entry without a fetch time, or that does not parse, is fetched again", async () => {
  for (const entry of [JSON.stringify({ keys: [keyB.jwk] }), "not json", "null", JSON.stringify({ fetchedAt: START })]) {
    restart();
    await cache.put(`jwks:${ISSUER}`, entry);
    expect(await signIn(keyA)).toBe(204);
  }
});

test("a shared cache that fails does not stop sign-in", async () => {
  vi.spyOn(cache, "get").mockRejectedValue(new Error("cache down"));
  vi.spyOn(cache, "put").mockRejectedValue(new Error("cache down"));
  expect(await signIn(keyA)).toBe(204);
});

test("a token without an expiry is refused", async () => {
  expect(await signIn(keyA, { exp: false })).toBe(401);
  expect(await signIn(keyA)).toBe(204);
});
