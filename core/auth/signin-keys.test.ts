import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import type { AppEnv } from "../types";
import { authMiddleware, resetJWKSCache } from "./middleware";

const ISSUER = "https://issuer.example.com/";
const KEYS_URL = `${ISSUER}keys`;
const FALLBACK_URL = `${ISSUER}.well-known/jwks.json`;
const SHARED_KEY = `jwks:v2:${ISSUER}`;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 0, 1);

interface TestKey { kid: string; privateKey: CryptoKey; jwk: JWK }

let keyA: TestKey;
let keyB: TestKey;
let published: () => Response;
let keyFetches: number;
let ttl: number | undefined;
let waitUntil: ((work: Promise<unknown>) => void) | undefined;
let discovery: () => Response;
let cache: MemoryKeyValue | undefined;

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
  app.use("*", authMiddleware({ issuer: ISSUER, jwksCache: cache, jwksCacheTtlSeconds: ttl, waitUntil }));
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
  ttl = waitUntil = undefined;
  publish(keyA);
  discovery = () => Response.json({ issuer: ISSUER, jwks_uri: KEYS_URL });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
    if (String(input) === KEYS_URL) {
      keyFetches++;
      return published();
    }
    if (String(input) === FALLBACK_URL) return Response.json({ keys: [keyB.jwk] });
    return discovery();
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

test("a shared cache entry without a usable fetch time, or that does not parse, is fetched again", async () => {
  for (const entry of [JSON.stringify({ keys: [keyB.jwk] }), "not json", "null", JSON.stringify({ fetchedAt: START }), JSON.stringify({ keys: [keyB.jwk], uri: KEYS_URL, fetchedAt: START + HOUR }), JSON.stringify({ keys: [keyB.jwk], fetchedAt: START })]) {
    restart();
    await cache!.put(SHARED_KEY, entry);
    expect(await signIn(keyA)).toBe(204);
  }
});

test("a shared cache that fails does not stop sign-in", async () => {
  vi.spyOn(cache!, "get").mockRejectedValue(new Error("cache down"));
  vi.spyOn(cache!, "put").mockRejectedValue(new Error("cache down"));
  expect(await signIn(keyA)).toBe(204);
});

test("a token without an expiry is refused", async () => {
  expect(await signIn(keyA, { exp: false })).toBe(401);
  expect(await signIn(keyA)).toBe(204);
});

test("a provider that withdraws every key ends sign-in when the cached keys expire", async () => {
  expect(await signIn(keyA)).toBe(204);
  publish();
  vi.setSystemTime(START + 59 * MINUTE);
  expect(await signIn(keyA)).toBe(204);
  vi.setSystemTime(START + 61 * MINUTE);
  expect(await signIn(keyA)).toBe(401);
  publish(keyB);
  expect(await signIn(keyB)).toBe(204);
});

test("a refresh that never finishes keeps expired keys in use for a few seconds only", async () => {
  expect(await signIn(keyA)).toBe(204);
  publish(keyB);
  vi.setSystemTime(START + 61 * MINUTE);
  const answer = published;
  published = () => new Promise<Response>(() => {}) as never;
  void signIn(keyA);
  await vi.waitFor(() => expect(keyFetches).toBe(2));

  published = answer;
  expect(await signIn(keyA)).toBe(204);
  expect(keyFetches).toBe(2);
  vi.setSystemTime(START + 61 * MINUTE + 4000);
  expect(await signIn(keyA)).toBe(401);
  expect(await signIn(keyB)).toBe(204);
});

test("many requests at once start one refresh, so that a provider with a rate limit can answer it", async () => {
  expect(await signIn(keyA)).toBe(204);
  published = () => new Promise<Response>((resolve) => {
    const answer = keyFetches > 3 ? new Response("slow down", { status: 429 }) : Response.json({ keys: [keyB.jwk] });
    setTimeout(resolve, 200, answer);
  }) as never;
  vi.setSystemTime(START + 61 * MINUTE);
  await Promise.all(Array.from({ length: 20 }, (_, i) => signIn({ ...keyB, kid: `unknown-${i}` })));
  expect(keyFetches).toBe(2);
  expect(await signIn(keyA)).toBe(401);
  expect(await signIn(keyB)).toBe(204);
});

test("a refresh is handed to waitUntil, so that it outlives its request", async () => {
  let kept: Promise<unknown>[] = [];
  waitUntil = (work) => void kept.push(work);
  const handedOver = async (key: TestKey, status: number) => {
    kept = [];
    expect(await signIn(key)).toBe(status);
    expect(kept).not.toHaveLength(0);
    await expect(Promise.all(kept)).resolves.toBeDefined();
  };
  await handedOver(keyA, 204);
  outage();
  vi.setSystemTime(START + 5 * MINUTE);
  await handedOver(keyB, 401);
  vi.setSystemTime(START + 2 * HOUR);
  await handedOver(keyA, 204);
});

test("without a shared cache an instance still limits its fetches for unknown key IDs", async () => {
  cache = undefined;
  expect(await signIn(keyA)).toBe(204);
  vi.setSystemTime(START + 5 * MINUTE);
  for (let i = 0; i < 5; i++) await signIn({ ...keyB, kid: `unknown-${i}` });
  expect(keyFetches).toBe(2);
});

test("a clock that steps back does not extend a key", async () => {
  expect(await signIn(keyA)).toBe(204);
  publish(keyB);
  vi.setSystemTime(START - 6 * HOUR);
  expect(await signIn(keyA)).toBe(401);
});

test("unusable members of a key set do not spoil the usable ones", async () => {
  published = () => Response.json({ keys: [null, "x", { kty: "oct", k: "c2VjcmV0", kid: "a" }, keyA.jwk] });
  expect(await signIn(keyA)).toBe(204);
});

test.each([
  ["a 503", () => new Response("unavailable", { status: 503 })],
  ["a 429", () => new Response("slow down", { status: 429 })],
  ["a 403", () => new Response("forbidden", { status: 403 })],
  ["a page that is not JSON", () => new Response("<html>maintenance</html>")],
])("while discovery answers with %s, the keys are refreshed from the location they came from", async (_name, answer) => {
  const keyC = await makeKey("c");
  expect(await signIn(keyA)).toBe(204);
  discovery = answer;
  vi.setSystemTime(START + 2 * HOUR);
  expect(await signIn(keyA)).toBe(204);
  expect(await signIn(keyB)).toBe(401);

  publish(keyC);
  restart();
  vi.setSystemTime(START + 4 * HOUR);
  expect(await signIn(keyA)).toBe(401);
  expect(await signIn(keyC)).toBe(204);
});

test("a discovery endpoint that never answers leaves time to fetch the keys", async () => {
  expect(await signIn(keyA)).toBe(204);
  const answer = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => {
    init!.signal!.throwIfAborted();
    if (String(input) === KEYS_URL) return answer(input, init);
    return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
  });
  publish(keyB);
  vi.setSystemTime(START + 2 * HOUR);
  expect(await signIn(keyA)).toBe(401);
  expect(await signIn(keyB)).toBe(204);
});

test("a provider without discovery is refreshed from the conventional location", async () => {
  discovery = () => new Response("not found", { status: 404 });
  expect(await signIn(keyB)).toBe(204);
  vi.setSystemTime(START + 2 * HOUR);
  expect(await signIn(keyB)).toBe(204);
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === FALLBACK_URL)).toHaveLength(2);
});

test("a TTL that is not a positive number is the default", async () => {
  for (const ttlSeconds of [NaN, 0, -5]) {
    restart();
    cache = undefined;
    vi.setSystemTime(START);
    publish(keyA);
    ttl = ttlSeconds;
    expect(await signIn(keyA)).toBe(204);
    publish(keyB);
    vi.setSystemTime(START + 59 * MINUTE);
    expect(await signIn(keyA)).toBe(204);
    vi.setSystemTime(START + 61 * MINUTE);
    expect(await signIn(keyA)).toBe(401);
  }
});
