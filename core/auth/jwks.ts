import { createLocalJWKSet, errors, type JWK, type JWTVerifyGetKey, type JSONWebKeySet } from "jose";
import type { KeyValue } from "../kv/port";

const DEFAULT_JWKS_CACHE_TTL = 3600;
// Cap the whole remote lookup (discovery + key fetch share one budget) so
// cold-start auth doesn't block on a slow OIDC provider.
const JWKS_FETCH_TIMEOUT_MS = 3000;

/** Shortest time between two key fetches an isolate starts for one issuer while it holds usable keys. */
const REFRESH_INTERVAL_MS = 60 * 1000;
/** How long the last good keys stay in use while the provider cannot be read. */
const MAX_OUTAGE_MS = 24 * 60 * 60 * 1000;

interface Mark {
  issuer: string;
  at: number;
}

interface KeySet {
  issuer: string;
  keys: JWK[];
  jwks: JWTVerifyGetKey;
  /** Where the provider served these keys. */
  uri: string;
  /** When the provider sent these keys, not when this isolate read them. */
  at: number;
}

// In-memory cache (per isolate)
let memoryCache: KeySet | null = null;
let lastRefresh: Mark | null = null;
let lastFailure: Mark | null = null;

function issuerBase(issuer: string): string {
  return issuer.endsWith("/") ? issuer : `${issuer}/`;
}

/**
 * Conventional JWKS location (`{issuer}/.well-known/jwks.json`). Used only as
 * a fallback when OIDC discovery is unavailable or omits `jwks_uri`.
 */
function jwksUrl(issuer: string): URL {
  return new URL(".well-known/jwks.json", issuerBase(issuer));
}

function describeFetchError(e: unknown): string {
  return e instanceof Error && e.name === "TimeoutError"
    ? `timed out after ${JWKS_FETCH_TIMEOUT_MS}ms`
    : `request failed: ${String(e)}`;
}

type DiscoveryResult = { uri: URL } | { reason: string };

/** Fetch and validate the discovery document; never throws. */
async function discover(issuer: string, signal: AbortSignal): Promise<DiscoveryResult> {
  let res: Response;
  try {
    res = await fetch(new URL(".well-known/openid-configuration", issuerBase(issuer)).toString(), { signal });
  } catch (e) {
    return { reason: describeFetchError(e) };
  }
  if (!res.ok) {
    // Release the unread body so the connection can return to the pool.
    await res.body?.cancel().catch(() => {});
    return { reason: `HTTP ${res.status}` };
  }

  let config: { issuer?: unknown; jwks_uri?: unknown };
  try {
    const parsed: unknown = await res.json();
    if (typeof parsed !== "object" || parsed === null) return { reason: "document is not a JSON object" };
    config = parsed;
  } catch {
    return { reason: "document is not valid JSON" };
  }

  // OIDC Discovery 1.0 §4.3: the document's issuer must match exactly.
  if (config.issuer !== issuer) {
    return { reason: `issuer mismatch: document says ${JSON.stringify(config.issuer)}` };
  }
  if (typeof config.jwks_uri !== "string" || config.jwks_uri === "") {
    return { reason: "document has no jwks_uri" };
  }
  let uri: URL;
  try {
    uri = new URL(config.jwks_uri);
  } catch {
    return { reason: `jwks_uri is not a valid URL: ${JSON.stringify(config.jwks_uri)}` };
  }
  // Never let discovery downgrade the key fetch to plain http: an
  // on-path attacker could swap in their own signing keys.
  const allowed = new URL(issuer).protocol === "http:" ? ["http:", "https:"] : ["https:"];
  if (!allowed.includes(uri.protocol)) {
    return { reason: `jwks_uri scheme ${uri.protocol} is not allowed for this issuer: ${uri}` };
  }
  return { uri };
}

/**
 * Resolve the JWKS endpoint for an issuer. Prefers `jwks_uri` from OIDC
 * discovery (`{issuer}/.well-known/openid-configuration`), since providers
 * differ (e.g. Dex serves `{issuer}/keys`). Falls back to `jwksUrl(issuer)`,
 * with a warning naming the reason, when discovery fails, times out, or
 * returns no usable `jwks_uri`. Pass `signal` to share a timeout budget
 * with the key fetch that follows, and `fallback` when a location is known to
 * have served this issuer's keys.
 */
export async function discoverJwksUri(
  issuer: string,
  signal: AbortSignal = AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
  fallback: URL = jwksUrl(issuer),
): Promise<URL> {
  const result = await discover(issuer, signal);
  if ("uri" in result) return result.uri;
  console.warn(`OIDC discovery for ${issuer} failed (${result.reason}); falling back to ${fallback}`);
  return fallback;
}

/** Versioned, because an entry outlives the TTL and only its fetch time says whether it is current. */
function jwksCacheKey(issuer: string): string {
  return `jwks:v2:${issuer}`;
}

export interface ResolveOptions {
  cache?: KeyValue;
  ttlSeconds?: number;
  /** Lets a refresh finish when the request that started it is cancelled. */
  waitUntil?: (work: Promise<unknown>) => void;
}

/** The provider answered with an empty key set: it stands behind no key any more. */
class NoKeysPublished extends Error {}

function ttlSecondsOf(opts: ResolveOptions): number {
  return opts.ttlSeconds && opts.ttlSeconds > 0 ? opts.ttlSeconds : DEFAULT_JWKS_CACHE_TTL;
}

function within(mark: { at: number } | null, ms: number): boolean {
  const age = mark ? Date.now() - mark.at : -1;
  return age >= 0 && age < ms;
}

function hasPublicKey(key: Partial<JWK> | null): boolean {
  if (key?.use === "enc") return false;
  if (key?.kty === "RSA") return Boolean(key.n && key.e);
  if (key?.kty === "AKP") return Boolean(key.pub);
  return (key?.kty === "EC" || key?.kty === "OKP") && Boolean(key.crv && key.x);
}

/** The public keys in `body`. Null when it holds none, so that such a response is never kept. */
function parseKeySet(issuer: string, body: unknown, uri: string, at: number): KeySet | null {
  const members = (body as Partial<JSONWebKeySet> | null)?.keys;
  const keys = Array.isArray(members) ? members.filter(hasPublicKey) : [];
  return keys.length > 0 ? { issuer, keys, jwks: createLocalJWKSet({ keys }), uri, at } : null;
}

async function readShared(issuer: string, cache: KeyValue | undefined): Promise<KeySet | null> {
  try {
    const cached = await cache?.get(jwksCacheKey(issuer));
    if (!cached) return null;
    const entry = JSON.parse(cached) as { fetchedAt?: unknown; uri?: unknown } | null;
    // A time in the future comes from another clock and says nothing about age.
    if (typeof entry?.fetchedAt !== "number" || entry.fetchedAt > Date.now()) return null;
    if (typeof entry.uri !== "string" || !URL.canParse(entry.uri)) return null;
    return parseKeySet(issuer, entry, entry.uri, entry.fetchedAt);
  } catch (e) {
    console.warn(`Reading the cached JWKS for ${issuer} failed:`, e);
    return null;
  }
}

/** Fetch the keys from the provider and cache them. Throws when it sends no usable set. */
function fetchKeys(issuer: string, opts: ResolveOptions, held: KeySet | null): Promise<KeySet> {
  const work = requestKeys(issuer, opts, held).catch((e: unknown) => {
    lastFailure = e instanceof NoKeysPublished ? null : { issuer, at: Date.now() };
    throw e;
  });
  opts.waitUntil?.(work.catch(() => {}));
  return work;
}

async function requestKeys(issuer: string, opts: ResolveOptions, held: KeySet | null): Promise<KeySet> {
  const at = Date.now();
  lastRefresh = { issuer, at };
  // Discovery and the key fetch share one timeout budget.
  const signal = AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS);
  // With a known key URL, discovery may use half of it, so that the keys can
  // still be fetched when discovery hangs.
  const uri = held
    ? await discoverJwksUri(issuer, AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS / 2), new URL(held.uri))
    : await discoverJwksUri(issuer, signal);
  let res: Response;
  try {
    res = await fetch(uri.toString(), { signal });
  } catch (e) {
    throw new Error(`Failed to fetch JWKS from ${uri}: ${describeFetchError(e)}`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Failed to fetch JWKS from ${uri}: HTTP ${res.status}`);
  }
  const body = await res.json().catch(() => null) as JSONWebKeySet | null;
  if (Array.isArray(body?.keys) && body.keys.length === 0) throw new NoKeysPublished(`${uri} publishes no keys`);
  const set = parseKeySet(issuer, body, uri.toString(), at);
  if (!set) throw new Error(`Failed to fetch JWKS from ${uri}: the response holds no public key`);

  memoryCache = set;
  try {
    await opts.cache?.put(jwksCacheKey(issuer), JSON.stringify({ keys: set.keys, uri: set.uri, fetchedAt: at }), {
      ttlSeconds: Math.max(ttlSecondsOf(opts), MAX_OUTAGE_MS / 1000),
    });
  } catch (e) {
    console.warn(`Caching the JWKS for ${issuer} failed:`, e);
  }
  return set;
}

function recent(mark: Mark | null, issuer: string): boolean {
  return mark?.issuer === issuer && within(mark, REFRESH_INTERVAL_MS);
}

/**
 * The keys to verify with: in-memory, then the shared cache, then the provider.
 * Keys older than the TTL are used only while a refresh runs or the provider
 * cannot be read, and no longer than `MAX_OUTAGE_MS`.
 */
async function currentKeys(issuer: string, opts: ResolveOptions): Promise<KeySet> {
  const ttlMs = ttlSecondsOf(opts) * 1000;
  let last = memoryCache?.issuer === issuer ? memoryCache : null;
  if (last && within(last, ttlMs)) return last;

  const shared = await readShared(issuer, opts.cache);
  if (shared && (!last || shared.at > last.at)) last = memoryCache = shared;
  if (last && within(last, ttlMs)) return last;

  if (!within(last, MAX_OUTAGE_MS)) last = null;
  // One refresh at a time: a crowd of requests would run into the provider's rate limit.
  const refreshing = lastRefresh?.issuer === issuer && within(lastRefresh, JWKS_FETCH_TIMEOUT_MS);
  if (last && (refreshing || recent(lastFailure, issuer))) return last;
  try {
    return await fetchKeys(issuer, opts, last);
  } catch (e) {
    if (e instanceof NoKeysPublished) {
      memoryCache = null;
      await opts.cache?.delete(jwksCacheKey(issuer)).catch(() => {});
    }
    if (!last || e instanceof NoKeysPublished) throw e;
    console.warn(`Keeping the JWKS fetched at ${new Date(last.at).toISOString()}:`, e);
    return last;
  }
}

/**
 * Newer keys than `current`, for a token that names a key `current` lacks.
 * Null when there are none, or when this isolate, or another one through the
 * shared cache, asked the provider within the last `REFRESH_INTERVAL_MS`.
 */
async function newerKeys(issuer: string, opts: ResolveOptions, current: KeySet): Promise<KeySet | null> {
  if (recent(lastRefresh, issuer)) return null;
  lastRefresh = { issuer, at: Date.now() };
  const work = (async () => {
    const shared = await readShared(issuer, opts.cache);
    if (!shared || !recent(shared, issuer)) return fetchKeys(issuer, opts, current);
    return shared.at > current.at ? memoryCache = shared : null;
  })().catch((e: unknown) => {
    console.warn("Refreshing the JWKS for an unknown key ID failed:", e);
    return null;
  });
  opts.waitUntil?.(work);
  return work;
}

/**
 * Resolve an issuer's signing keys through a 3-tier cache: in-memory, shared
 * cache, provider. The cross-isolate tier is the generic `KeyValue` port
 * (ADR-012 §2). A key ID the cached set lacks refreshes the set once (ADR-002).
 */
export async function resolveJWKS(issuer: string, opts: ResolveOptions = {}): Promise<JWTVerifyGetKey> {
  const current = await currentKeys(issuer, opts);
  return async (header, token) => {
    try {
      return await current.jwks(header, token);
    } catch (e) {
      if (!(e instanceof errors.JWKSNoMatchingKey) || !header?.kid) throw e;
      const newer = await newerKeys(issuer, opts, current);
      if (!newer) throw e;
      return newer.jwks(header, token);
    }
  };
}

/** Reset in-memory cache (for testing) */
export function resetJWKSCache(): void {
  memoryCache = null;
  lastRefresh = null;
  lastFailure = null;
}

if (import.meta.vitest) {
  const { test, expect, beforeAll, beforeEach, afterEach, vi } = import.meta.vitest;
  const { generateKeyPair, SignJWT, exportJWK, jwtVerify } = await import("jose");

  const TEST_ISSUER = "https://test-issuer.example.com/";
  const TEST_AUDIENCE = "test-audience";
  const DISCOVERY_URL = `${TEST_ISSUER}.well-known/openid-configuration`;
  const FALLBACK_JWKS_URL = `${TEST_ISSUER}.well-known/jwks.json`;
  const KEYS_URL = `${TEST_ISSUER}keys`;

  let privateKey: CryptoKey;
  let jwksJson: JSONWebKeySet;

  beforeAll(async () => {
    const kp = await generateKeyPair("RS256");
    privateKey = kp.privateKey as CryptoKey;
    const pub = await exportJWK(kp.publicKey);
    jwksJson = { keys: [{ ...pub, kid: "test-key", alg: "RS256" }] };
  });

  beforeEach(() => {
    resetJWKSCache();
  });

  // Runs even when an assertion fails, so a stubbed fetch or a silenced
  // console never leaks into the next test.
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

  async function expectVerifies(jwks: JWTVerifyGetKey) {
    const token = await buildToken();
    const { payload } = await jwtVerify(token, jwks, { issuer: TEST_ISSUER, audience: TEST_AUDIENCE });
    expect(payload.sub).toBe("user-1");
  }

  function mockCache(): KeyValue & { _store: Map<string, string> } {
    const store = new Map<string, string>();
    return {
      _store: store,
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      delete: vi.fn(async (key: string) => {
        store.delete(key);
      }),
    };
  }

  /** Stub fetch with a URL → response table; unknown URLs return 404. */
  function routedFetch(routes: Record<string, () => Response | Promise<Response>>) {
    const spy = vi.fn((input: string | URL | Request, _init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const route = routes[url];
      return Promise.resolve(route ? route() : new Response("Not Found", { status: 404 }));
    });
    vi.stubGlobal("fetch", spy);
    return spy;
  }

  /** A provider whose discovery advertises keys at `{issuer}keys` (Dex-style). */
  function discoveryRoutes() {
    return {
      [DISCOVERY_URL]: () => Response.json({ issuer: TEST_ISSUER, jwks_uri: KEYS_URL }),
      [KEYS_URL]: () => Response.json(jwksJson),
    };
  }

  function fetchedUrls(spy: ReturnType<typeof routedFetch>): string[] {
    return spy.mock.calls.map((c) => String(c[0]));
  }

  /** Silence the expected discovery-fallback warning; returns the spy. */
  function silenceWarn() {
    return vi.spyOn(console, "warn").mockImplementation(() => {});
  }

  /** Assert discovery falls back to the conventional URL and warns once with `reason`. */
  async function expectFallback(reason: RegExp, issuer = TEST_ISSUER) {
    const warn = silenceWarn();
    expect((await discoverJwksUri(issuer)).toString()).toBe(jwksUrl(issuer).toString());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(reason);
    warn.mockRestore();
  }

  // --- resolveJWKS caching tests ---

  test("resolveJWKS fetches from remote and caches it", async () => {
    const cache = mockCache();
    const spy = routedFetch(discoveryRoutes());

    const jwks = await resolveJWKS(TEST_ISSUER, { cache, ttlSeconds: 600 });
    expect(fetchedUrls(spy)).toEqual([DISCOVERY_URL, KEYS_URL]);
    expect(JSON.parse(cache._store.get(`jwks:v2:${TEST_ISSUER}`)!)).toEqual({ ...jwksJson, uri: KEYS_URL, fetchedAt: expect.any(Number) });

    // Verify the cached JWKS actually works for token verification
    await expectVerifies(jwks);
  });

  test("resolveJWKS uses the shared cache with no fetch at all (different isolate)", async () => {
    const cache = mockCache();
    // Pre-populate the shared cache
    cache._store.set(`jwks:v2:${TEST_ISSUER}`, JSON.stringify({ ...jwksJson, uri: KEYS_URL, fetchedAt: Date.now() }));
    const spy = routedFetch(discoveryRoutes());

    const jwks = await resolveJWKS(TEST_ISSUER, { cache });
    expect(fetchedUrls(spy)).toEqual([]);

    await expectVerifies(jwks);
  });

  test("resolveJWKS uses in-memory cache on repeated calls (same isolate)", async () => {
    const cache = mockCache();
    cache._store.set(`jwks:v2:${TEST_ISSUER}`, JSON.stringify({ ...jwksJson, uri: KEYS_URL, fetchedAt: Date.now() }));
    const spy = routedFetch(discoveryRoutes());

    // First call → reads from the shared cache
    await resolveJWKS(TEST_ISSUER, { cache });
    expect(cache.get).toHaveBeenCalledTimes(1);

    // Second call → in-memory, no shared-cache read
    await resolveJWKS(TEST_ISSUER, { cache });
    expect(cache.get).toHaveBeenCalledTimes(1);
    expect(fetchedUrls(spy)).toEqual([]);
  });

  test("resolveJWKS works without a shared cache (in-memory only)", async () => {
    const spy = routedFetch(discoveryRoutes());

    const jwks = await resolveJWKS(TEST_ISSUER);
    expect(fetchedUrls(spy)).toEqual([DISCOVERY_URL, KEYS_URL]);

    // Second call uses in-memory cache
    await resolveJWKS(TEST_ISSUER);
    expect(fetchedUrls(spy)).toEqual([DISCOVERY_URL, KEYS_URL]);

    await expectVerifies(jwks);
  });

  test("resolveJWKS throws, naming the URL, when the fallback key fetch fails", async () => {
    silenceWarn();
    routedFetch({});

    await expect(resolveJWKS(TEST_ISSUER)).rejects.toThrow(
      `Failed to fetch JWKS from ${FALLBACK_JWKS_URL}: HTTP 404`,
    );
  });

  // --- JWKS endpoint discovery ---

  test("discoverJwksUri handles an issuer without a trailing slash", async () => {
    routedFetch({
      "https://dex.example.com/dex/.well-known/openid-configuration": () =>
        Response.json({ issuer: "https://dex.example.com/dex", jwks_uri: "https://dex.example.com/dex/keys" }),
    });

    const uri = await discoverJwksUri("https://dex.example.com/dex");
    expect(uri.toString()).toBe("https://dex.example.com/dex/keys");
  });

  test("discoverJwksUri falls back on non-2xx and releases the response body", async () => {
    let cancelled = false;
    routedFetch({
      [DISCOVERY_URL]: () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 }),
    });
    await expectFallback(/HTTP 503/);
    expect(cancelled).toBe(true);
  });

  test("discoverJwksUri falls back when jwks_uri is missing or invalid", async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{}, /no jwks_uri/],
      [{ jwks_uri: "" }, /no jwks_uri/],
      [{ jwks_uri: 42 }, /no jwks_uri/],
      [{ jwks_uri: "not a url" }, /not a valid URL/],
      [{ jwks_uri: "file:///etc/keys" }, /scheme file: is not allowed/],
    ];
    for (const [body, reason] of cases) {
      routedFetch({ [DISCOVERY_URL]: () => Response.json({ issuer: TEST_ISSUER, ...body }) });
      await expectFallback(reason);
    }
  });

  test("discoverJwksUri falls back when the document's issuer is missing or differs", async () => {
    for (const body of [
      { jwks_uri: KEYS_URL },
      { issuer: "http://other-tenant/", jwks_uri: KEYS_URL },
      // Exact match: a trailing-slash difference is a misconfiguration too.
      { issuer: TEST_ISSUER.replace(/\/$/, ""), jwks_uri: KEYS_URL },
    ]) {
      routedFetch({ [DISCOVERY_URL]: () => Response.json(body) });
      await expectFallback(/issuer mismatch/);
    }
  });

  test("discoverJwksUri rejects an http jwks_uri for an https issuer", async () => {
    routedFetch({
      [DISCOVERY_URL]: () => Response.json({ issuer: TEST_ISSUER, jwks_uri: "http://attacker.example/keys" }),
    });
    await expectFallback(/scheme http: is not allowed/);
  });

  test("discoverJwksUri accepts an http jwks_uri for an http issuer (local Dex)", async () => {
    routedFetch({
      "http://localhost:5556/dex/.well-known/openid-configuration": () =>
        Response.json({ issuer: "http://localhost:5556/dex", jwks_uri: "http://localhost:5556/dex/keys" }),
    });
    expect((await discoverJwksUri("http://localhost:5556/dex")).toString()).toBe("http://localhost:5556/dex/keys");
  });

  test("discoverJwksUri falls back on malformed JSON, timeout or network error", async () => {
    routedFetch({ [DISCOVERY_URL]: () => new Response("<html>", { status: 200 }) });
    await expectFallback(/not valid JSON/);

    routedFetch({ [DISCOVERY_URL]: () => Response.json(null) });
    await expectFallback(/not a JSON object/);

    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new DOMException("aborted", "TimeoutError"))));
    await expectFallback(/timed out/);

    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("network down"))));
    await expectFallback(/request failed: TypeError: network down/);
  });

  test("resolveJWKS shares one timeout budget between discovery and the key fetch", async () => {
    const spy = routedFetch(discoveryRoutes());

    await resolveJWKS(TEST_ISSUER);
    const signals = spy.mock.calls.map((c) => c[1]?.signal);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeDefined();
    expect(signals[1]).toBe(signals[0]);
  });

  test("resolveJWKS names the URL when the key fetch times out", async () => {
    routedFetch({
      [DISCOVERY_URL]: () => Response.json({ issuer: TEST_ISSUER, jwks_uri: KEYS_URL }),
      [KEYS_URL]: () => Promise.reject(new DOMException("aborted", "TimeoutError")),
    });

    await expect(resolveJWKS(TEST_ISSUER)).rejects.toThrow(
      `Failed to fetch JWKS from ${KEYS_URL}: timed out after 3000ms`,
    );
  });

  test("resolveJWKS still works via the fallback path when discovery is unavailable", async () => {
    silenceWarn();
    const spy = routedFetch({ [FALLBACK_JWKS_URL]: () => Response.json(jwksJson) });

    const jwks = await resolveJWKS(TEST_ISSUER);
    expect(fetchedUrls(spy)).toEqual([DISCOVERY_URL, FALLBACK_JWKS_URL]);

    await expectVerifies(jwks);
  });
}
