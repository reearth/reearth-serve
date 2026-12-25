/**
 * One password attempt, for the form and for `Authorization: Basic` alike
 * (ADR-013 B7).
 *
 * PBKDF2 runs at 100 000 iterations (the workerd cap), which is tens of
 * milliseconds of CPU. A tool that sends Basic on every tile request would pay that per
 * request, so each isolate remembers the checks that succeeded, each for the
 * client that sent it. A memo hit skips the limiter, so a password that one
 * client proved must stay a guess like any other when another client sends it.
 *
 * The memo key is an HMAC under a random per-isolate key, so the map never
 * holds a password or anything that can be checked against one offline, and
 * it includes `password_version`, so a password change misses at once.
 */

import type { AssetProtection } from "../asset/repository";
import type { RequestLimits } from "../limits/port";
import { takeAll } from "../limits/usecase";
import { verifyPassword } from "./password";
import { attemptRules, clientNetwork } from "./ratelimit";

const MEMO_TTL_MS = 300_000;
const MEMO_MAX_ENTRIES = 1_000;

export class PasswordMemo {
  readonly #expiresAt = new Map<string, number>();
  #key: Promise<CryptoKey> | null = null;

  constructor(private readonly maxEntries = MEMO_MAX_ENTRIES) {}

  async keyFor(assetId: string, passwordVersion: number, client: string, password: string): Promise<string> {
    // Created on first use: Workers refuse random values outside a request.
    this.#key ??= crypto.subtle.importKey(
      "raw",
      crypto.getRandomValues(new Uint8Array(32)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      await this.#key,
      new TextEncoder().encode(`${assetId}|${passwordVersion}|${client}|${password}`),
    );
    return btoa(String.fromCharCode(...new Uint8Array(mac)));
  }

  /** True on a live entry, which also becomes the most recently used. */
  has(key: string, now: number): boolean {
    const expiresAt = this.#expiresAt.get(key);
    if (expiresAt === undefined) return false;
    this.#expiresAt.delete(key);
    if (expiresAt <= now) return false;
    this.#expiresAt.set(key, expiresAt);
    return true;
  }

  add(key: string, now: number): void {
    this.#expiresAt.delete(key);
    this.#expiresAt.set(key, now + MEMO_TTL_MS);
    while (this.#expiresAt.size > this.maxEntries) {
      this.#expiresAt.delete(this.#expiresAt.keys().next().value!);
    }
  }
}

const isolateMemo = new PasswordMemo();

/** Longer than a check takes. The request that runs it can end before it, and then nothing answers. */
const SAME_ATTEMPT_WAIT_MS = 2_000;
const MAX_RUNNING = 1_000;
const running = new Map<string, Promise<AttemptResult>>();

export type AttemptResult =
  | { kind: "ok" }
  | { kind: "wrong" }
  | { kind: "limited"; retryAfterSeconds: number }
  /** The attempt could not be counted, so the password was not checked. */
  | { kind: "unavailable" };

export interface AttemptDeps {
  limits: RequestLimits;
  /** `SIGNING_SECRET`. */
  signingSecret: string;
}

/** Check `password` against `protection`, memoized and rate limited. */
export async function attemptPassword(
  deps: AttemptDeps,
  assetId: string,
  protection: AssetProtection,
  password: string | undefined,
  ip: string | null,
  now: number,
): Promise<AttemptResult> {
  if (password === undefined) return countedCheck(deps, assetId, ip, now, async () => false);
  const client = clientNetwork(ip);
  if (client === null) return countedCheck(deps, assetId, ip, now, () => verifyPassword(password, protection));

  const memoKey = await isolateMemo.keyFor(assetId, protection.version, client, password);
  // A tool that sends a password with many requests at once makes one attempt, not many.
  for (let waits = 0; ; waits++) {
    if (isolateMemo.has(memoKey, now)) return { kind: "ok" };
    const same = running.get(memoKey);
    if (!same || waits === 2) break;
    const result = await resultWithin(same, SAME_ATTEMPT_WAIT_MS);
    if (result) return result;
    // One of those that waited takes over, and the others wait once more, for that one.
    if (running.get(memoKey) === same) running.delete(memoKey);
  }

  const check = countedCheck(deps, assetId, ip, now, async () => {
    const right = await verifyPassword(password, protection);
    if (right) isolateMemo.add(memoKey, now);
    return right;
  });
  running.set(memoKey, check);
  if (running.size > MAX_RUNNING) running.delete(running.keys().next().value!);
  try {
    return await check;
  } finally {
    if (running.get(memoKey) === check) running.delete(memoKey);
  }
}

/** Counts the attempt before `verify` runs, or attempts that arrive together would all be checked. */
async function countedCheck(
  { limits, signingSecret }: AttemptDeps, assetId: string, ip: string | null, now: number, verify: () => Promise<boolean>,
): Promise<AttemptResult> {
  let taken;
  try {
    taken = await takeAll(limits, await attemptRules(signingSecret, assetId, ip), now);
  } catch (e) {
    console.error("A password was not checked, because the attempt could not be counted:", e);
    return { kind: "unavailable" };
  }
  if (!taken.ok) return { kind: "limited", retryAfterSeconds: taken.retryAfterSeconds };
  if (!(await verify())) return { kind: "wrong" };
  await taken.refund().catch((e: unknown) => console.error("Failed to refund a right password:", e));
  return { kind: "ok" };
}

/** The result, or null when the check failed or takes longer. */
async function resultWithin(check: Promise<AttemptResult>, ms: number): Promise<AttemptResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(resolve, ms, null); });
  try {
    return await Promise.race([check.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test("memo entries expire after 300 s", async () => {
    const memo = new PasswordMemo();
    const key = await memo.keyFor("a", 1, "192.0.2.1", "pw");
    memo.add(key, 0);
    expect(memo.has(key, MEMO_TTL_MS - 1)).toBe(true);
    expect(memo.has(key, MEMO_TTL_MS)).toBe(false);
  });

  test("the least recently used entry is evicted past the cap", async () => {
    const memo = new PasswordMemo(2);
    const [a, b, c] = await Promise.all(["a", "b", "c"].map((id) => memo.keyFor(id, 1, "192.0.2.1", "pw")));
    memo.add(a, 0);
    memo.add(b, 0);
    expect(memo.has(a, 1)).toBe(true);
    memo.add(c, 0);
    expect(memo.has(b, 1)).toBe(false);
    expect(memo.has(a, 1)).toBe(true);
    expect(memo.has(c, 1)).toBe(true);
  });

  test("the key binds asset, password version, client and password", async () => {
    const memo = new PasswordMemo();
    const key = await memo.keyFor("a", 1, "192.0.2.1", "pw");
    expect(await memo.keyFor("a", 1, "192.0.2.1", "pw")).toBe(key);
    for (const [assetId, version, client, password] of [["b", 1, "192.0.2.1", "pw"], ["a", 2, "192.0.2.1", "pw"], ["a", 1, "192.0.2.2", "pw"], ["a", 1, "192.0.2.1", "pW"]] as const) {
      expect(await memo.keyFor(assetId, version, client, password)).not.toBe(key);
    }
    expect(atob(key)).toHaveLength(32);
    expect(await new PasswordMemo().keyFor("a", 1, "192.0.2.1", "pw")).not.toBe(key);
  });
}
