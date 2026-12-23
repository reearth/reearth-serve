import type { KeyValue } from "../../core/kv/port";
import type { VerifiedCaller } from "../../core/auth/types";
import { TenancyUnavailableError } from "../../core/tenancy/port";
import { DIRECTORY_TIMEOUT_MS, type DirectoryClient } from "./client";

export const KV_TTL_SECONDS = 3600;
const MEMORY_MAX_ENTRIES = 10_000;

type CachedId = { id: string; expiresAt: number };

export type IdentityMemory = {
  ids: Map<string, CachedId>;
  inflight: Map<string, Promise<string>>;
};

export function identityMemory(): IdentityMemory {
  return { ids: new Map(), inflight: new Map() };
}

const isolateMemory = identityMemory();

/** A `sub` is unique only within its issuer, and a user id only within its directory. */
export type IdentityRealm = { issuer: string; origin: string };

type IdentityDeps = { client: Pick<DirectoryClient, "me">; kv: KeyValue; realm: IdentityRealm; memory?: IdentityMemory };

async function cacheKey(sub: string, { issuer, origin }: IdentityRealm): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([issuer, origin, sub]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return `directory:user-id:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function parseCached(raw: string | null): CachedId | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === "object" && value !== null &&
      "id" in value && typeof value.id === "string" &&
      "expiresAt" in value && typeof value.expiresAt === "number"
    ) {
      return { id: value.id, expiresAt: value.expiresAt };
    }
  } catch {
    return null;
  }
  return null;
}

function remember(ids: IdentityMemory["ids"], key: string, cached: CachedId): void {
  ids.delete(key);
  ids.set(key, cached);
  if (ids.size > MEMORY_MAX_ENTRIES) {
    const oldest = ids.keys().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
}

async function lookUp(caller: VerifiedCaller, key: string, deps: IdentityDeps, memory: IdentityMemory): Promise<string> {
  const now = Date.now();
  const inKv = parseCached(await deps.kv.get(key).catch(() => null));
  if (inKv && inKv.expiresAt > now) {
    remember(memory.ids, key, inKv);
    return inKv.id;
  }

  const id = await deps.client.me(caller.credential);
  const cached = { id, expiresAt: now + KV_TTL_SECONDS * 1000 };
  remember(memory.ids, key, cached);
  await deps.kv
    .put(key, JSON.stringify(cached), { ttlSeconds: KV_TTL_SECONDS })
    .catch((e: unknown) => console.warn("Failed to cache the directory user id:", e));
  return id;
}

export async function resolveDirectoryUserId(caller: VerifiedCaller, deps: IdentityDeps): Promise<string> {
  const memory = deps.memory ?? isolateMemory;
  const key = await cacheKey(caller.sub, deps.realm);
  const inMemory = memory.ids.get(key);
  if (inMemory && inMemory.expiresAt > Date.now()) return inMemory.id;

  const shared = memory.inflight.get(key);
  if (shared) return join(shared, () => evict(memory, key, shared));

  const pending: Promise<string> = lookUp(caller, key, deps, memory).finally(() => evict(memory, key, pending));
  memory.inflight.set(key, pending);
  return pending;
}

function evict(memory: IdentityMemory, key: string, pending: Promise<string>): void {
  if (memory.inflight.get(key) === pending) memory.inflight.delete(key);
}

/** The lookup belongs to another request, which a Worker may cancel before it settles. */
async function join(shared: Promise<string>, onExpiry: () => void): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpiry();
      reject(new TenancyUnavailableError("The shared directory user id lookup did not settle"));
    }, DIRECTORY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([shared, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function forgetDirectoryUserId(sub: string, deps: Omit<IdentityDeps, "client">): Promise<void> {
  const key = await cacheKey(sub, deps.realm);
  (deps.memory ?? isolateMemory).ids.delete(key);
  await deps.kv.delete(key).catch((e: unknown) => console.warn("Failed to evict the directory user id:", e));
}

if (import.meta.vitest) {
  const { test, expect, vi, describe, beforeEach, afterEach } = import.meta.vitest;
  const { MemoryKeyValue } = await import("../memory/memory-kv");
  const { BearerCredential } = await import("../../core/auth/types");
  const { UnknownAccountError } = await import("../../core/tenancy/port");

  const caller: VerifiedCaller = { kind: "user", sub: "idp|alice", credential: new BearerCredential("t") };
  const realm = { issuer: "https://idp.example.test/", origin: "https://directory.example.test" };
  const KEY = await cacheKey(caller.sub, realm);
  const ONE_HOUR_MS = 3_600_000;
  const NOW = 1_000_000;

  function setup(me: () => Promise<string> = async () => "acc-1") {
    return { client: { me: vi.fn(me) }, kv: new MemoryKeyValue(), realm, memory: identityMemory() };
  }

  /** Hashing the cache key settles outside the fake clock. */
  async function until(ready: () => boolean): Promise<void> {
    while (!ready()) await new Promise((resolve) => setImmediate(resolve));
  }

  describe("resolveDirectoryUserId", () => {
    beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] }));
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    test("a miss asks the directory once, then memory answers", async () => {
      const deps = setup();
      expect(await resolveDirectoryUserId(caller, deps)).toBe("acc-1");
      expect(await resolveDirectoryUserId(caller, deps)).toBe("acc-1");
      expect(deps.client.me).toHaveBeenCalledOnce();
    });

    test("a KV hit answers a fresh isolate without asking the directory", async () => {
      const deps = setup();
      await resolveDirectoryUserId(caller, deps);
      const freshIsolate = { ...deps, memory: identityMemory() };
      expect(await resolveDirectoryUserId(caller, freshIsolate)).toBe("acc-1");
      expect(deps.client.me).toHaveBeenCalledOnce();
      expect(freshIsolate.memory.ids.get(KEY)?.id).toBe("acc-1");
    });

    test("a fetch is cached for exactly one hour in KV and in memory", async () => {
      const deps = setup();
      const put = vi.spyOn(deps.kv, "put");
      await resolveDirectoryUserId(caller, deps);
      expect(put).toHaveBeenCalledExactlyOnceWith(
        KEY,
        JSON.stringify({ id: "acc-1", expiresAt: NOW + ONE_HOUR_MS }),
        { ttlSeconds: 3600 },
      );
      vi.advanceTimersByTime(ONE_HOUR_MS - 1);
      await resolveDirectoryUserId(caller, { ...deps, memory: identityMemory() });
      await resolveDirectoryUserId(caller, deps);
      expect(deps.client.me).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1);
      await resolveDirectoryUserId(caller, deps);
      expect(deps.client.me).toHaveBeenCalledTimes(2);
    });

    test("a KV hit keeps the KV expiry in memory instead of extending it", async () => {
      const deps = setup();
      await deps.kv.put(KEY, JSON.stringify({ id: "acc-1", expiresAt: NOW + 60_000 }));
      expect(await resolveDirectoryUserId(caller, deps)).toBe("acc-1");
      expect(deps.client.me).not.toHaveBeenCalled();
      expect(deps.memory.ids.get(KEY)?.expiresAt).toBe(NOW + 60_000);
      await deps.kv.delete(KEY);
      vi.advanceTimersByTime(60_000);
      await resolveDirectoryUserId(caller, deps);
      expect(deps.client.me).toHaveBeenCalledOnce();
    });

    test("memory holds at most 10,000 subs and drops the oldest first", async () => {
      const deps = setup();
      for (let n = 0; n < 10_000; n++) deps.memory.ids.set(`key-${n}`, { id: `acc-${n}`, expiresAt: NOW + ONE_HOUR_MS });
      await resolveDirectoryUserId(caller, deps);
      expect(deps.memory.ids.size).toBe(10_000);
      expect(deps.memory.ids.has("key-0")).toBe(false);
      expect(deps.memory.ids.has("key-1")).toBe(true);
      expect(deps.memory.ids.has(KEY)).toBe(true);
    });

    test("a 401 is not cached, so the next request asks again", async () => {
      const deps = setup(async () => { throw new UnknownAccountError(); });
      await expect(resolveDirectoryUserId(caller, deps)).rejects.toBeInstanceOf(UnknownAccountError);
      await expect(resolveDirectoryUserId(caller, deps)).rejects.toBeInstanceOf(UnknownAccountError);
      expect(deps.client.me).toHaveBeenCalledTimes(2);
      expect(deps.memory.ids.size).toBe(0);
      expect(deps.memory.inflight.size).toBe(0);
      expect(deps.kv.size).toBe(0);
    });

    test("an unreadable KV value counts as a miss", async () => {
      const deps = setup();
      await deps.kv.put(KEY, "not json");
      expect(await resolveDirectoryUserId(caller, deps)).toBe("acc-1");
      expect(deps.client.me).toHaveBeenCalledOnce();
    });

    test("a failing KV read counts as a miss", async () => {
      const deps = setup();
      vi.spyOn(deps.kv, "get").mockRejectedValue(new Error("kv down"));
      expect(await resolveDirectoryUserId(caller, deps)).toBe("acc-1");
      expect(deps.client.me).toHaveBeenCalledOnce();
    });

    test("a failing KV write is logged, and memory still answers the next request", async () => {
      const deps = setup();
      vi.spyOn(deps.kv, "put").mockRejectedValue(new Error("kv down"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await resolveDirectoryUserId(caller, deps)).toBe("acc-1");
      expect(warn).toHaveBeenCalledOnce();
      expect(await resolveDirectoryUserId(caller, deps)).toBe("acc-1");
      expect(deps.client.me).toHaveBeenCalledOnce();
    });

    test("concurrent cold lookups for one sub share one directory call", async () => {
      const deps = setup();
      const ids = await Promise.all(Array.from({ length: 5 }, () => resolveDirectoryUserId(caller, deps)));
      expect(ids).toEqual(Array(5).fill("acc-1"));
      expect(deps.client.me).toHaveBeenCalledOnce();
      expect(deps.memory.inflight.size).toBe(0);
    });

    test("a joiner whose shared lookup never settles fails closed after the directory timeout", async () => {
      const deps = setup(() => new Promise<string>(() => {}));
      void resolveDirectoryUserId(caller, deps);
      await until(() => deps.memory.inflight.size === 1);
      const joiner = resolveDirectoryUserId(caller, deps).catch((e: unknown) => e);
      await until(() => vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(2999);
      expect(deps.memory.inflight.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await joiner).toBeInstanceOf(TenancyUnavailableError);
      expect(deps.memory.inflight.size).toBe(0);
    });

    test("a stale lookup settling late leaves the newer lookup shared", async () => {
      let settleStale = (_: string) => {};
      const deps = setup(() => new Promise<string>((resolve) => { settleStale = resolve; }));
      const stale = resolveDirectoryUserId(caller, deps);
      await until(() => deps.memory.inflight.size === 1);
      const joiner = resolveDirectoryUserId(caller, deps).catch(() => {});
      await until(() => vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(3000);
      await joiner;
      deps.client.me.mockImplementation(() => new Promise<string>(() => {}));
      void resolveDirectoryUserId(caller, deps);
      await until(() => deps.memory.inflight.size === 1);
      const newer = deps.memory.inflight.get(KEY);
      settleStale("acc-1");
      expect(await stale).toBe("acc-1");
      expect(deps.memory.inflight.get(KEY)).toBe(newer);
    });

    test.each([
      ["issuer", { issuer: "https://other-idp.example.test/" }],
      ["directory", { origin: "https://other-directory.example.test" }],
    ])("a mapping cached under one %s is not used under another", async (_, change) => {
      const deps = setup();
      await resolveDirectoryUserId(caller, deps);
      deps.client.me.mockResolvedValue("acc-2");
      const moved = { ...deps, realm: { ...realm, ...change } };
      expect(await resolveDirectoryUserId(caller, moved)).toBe("acc-2");
      await forgetDirectoryUserId(caller.sub, moved);
      expect(await resolveDirectoryUserId(caller, deps)).toBe("acc-1");
      expect(deps.client.me).toHaveBeenCalledTimes(2);
    });

    test("forgetting a sub drops it from both tiers", async () => {
      const deps = setup();
      await resolveDirectoryUserId(caller, deps);
      await forgetDirectoryUserId(caller.sub, deps);
      expect(deps.memory.ids.size).toBe(0);
      expect(deps.kv.size).toBe(0);
      await resolveDirectoryUserId(caller, deps);
      expect(deps.client.me).toHaveBeenCalledTimes(2);
    });
  });
}
