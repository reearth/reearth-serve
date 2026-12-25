/** How far guessing a password gets, on the store both runtimes use (ADR-013 B7). */
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { SqlRequestLimits } from "../../adapters/sql/request-limits";
import type { AssetProtection } from "../asset/repository";
import type { RequestLimits } from "../limits/port";
import { attemptPassword } from "./attempt";
import { hashPassword } from "./password";
import { ATTEMPTS_PER_ASSET, ATTEMPTS_PER_CLIENT, ATTEMPTS_PER_SITE, ATTEMPTS_WITHOUT_ADDRESS, ATTEMPT_WINDOW_MS } from "./ratelimit";

const SECRET = "attempt-limits-secret-of-32-bytes!";
const NOW = 1_800_000_000_000;

let limits: RequestLimits;
let sql: ReturnType<typeof createSqliteClient>;
let protection: AssetProtection;
let right: string;
let runs = 0;

beforeEach(async () => {
  sql = createSqliteClient();
  limits = new SqlRequestLimits(sql);
  // A new one each time, because the module remembers passwords that were right.
  right = `right-password-${runs++}`;
  protection = { ...(await hashPassword(right, { iterations: 1000 })), version: 1 };
  return () => { vi.restoreAllMocks(); };
});

const attempt = (password: string | undefined, ip: string | null, now = NOW, assetId = "a") =>
  attemptPassword({ limits, signingSecret: SECRET }, assetId, protection, password, ip, now);

const derivations = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([algorithm]) => (algorithm as Pbkdf2Params).name === "PBKDF2").length;

async function kinds(attempts: Promise<{ kind: string }>[]) {
  const counts: Record<string, number> = {};
  for (const { kind } of await Promise.all(attempts)) counts[kind] = (counts[kind] ?? 0) + 1;
  return counts;
}

async function inSequence(count: number, ip: (i: number) => string | null, now = NOW) {
  const counts: Record<string, number> = {};
  for (let i = 0; i < count; i++) {
    const { kind } = await attempt(`guess-${i}`, ip(i), now);
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

describe("one client", () => {
  test("guesses sent together are limited like guesses sent in turn, and a refused one is not checked", async () => {
    const derive = vi.spyOn(crypto.subtle, "deriveBits");
    const sent = Array.from({ length: 500 }, (_, i) => attempt(`guess-${i}`, "192.0.2.1"));
    expect(await kinds(sent)).toEqual({ wrong: ATTEMPTS_PER_CLIENT, limited: 500 - ATTEMPTS_PER_CLIENT });
    expect(derivations(derive)).toBe(ATTEMPTS_PER_CLIENT);
    expect((await attempt(right, "192.0.2.1")).kind).toBe("limited");
  });

  test("the addresses of one IPv6 /64 are one client", async () => {
    expect(await inSequence(100, (i) => `2001:db8:1:2:${(i + 1).toString(16)}::1`)).toEqual({ wrong: ATTEMPTS_PER_CLIENT, limited: 100 - ATTEMPTS_PER_CLIENT });
    expect(await attempt(right, "2001:db8:1:3::1")).toEqual({ kind: "ok" });
  });

  test("the limit holds to the last second of the window, and ends with it", async () => {
    await attempt("first", "192.0.2.1");
    const late = NOW + ATTEMPT_WINDOW_MS - 1000;
    expect(await inSequence(50, () => "192.0.2.1", late)).toEqual({ wrong: ATTEMPTS_PER_CLIENT - 1, limited: 51 - ATTEMPTS_PER_CLIENT });
    expect(await attempt(right, "192.0.2.1", late)).toEqual({ kind: "limited", retryAfterSeconds: 1 });
    expect(await attempt(right, "192.0.2.1", NOW + ATTEMPT_WINDOW_MS)).toEqual({ kind: "ok" });
  });

  test("a form without a password counts", async () => {
    for (let i = 0; i < ATTEMPTS_PER_CLIENT; i++) expect((await attempt(undefined, "192.0.2.1")).kind).toBe("wrong");
    expect((await attempt(right, "192.0.2.1")).kind).toBe("limited");
  });

  test("a right password is not counted, and does not clear the wrong ones before it", async () => {
    expect(await inSequence(ATTEMPTS_PER_CLIENT - 1, () => "192.0.2.1")).toEqual({ wrong: ATTEMPTS_PER_CLIENT - 1 });
    expect(await attempt(right, "192.0.2.1")).toEqual({ kind: "ok" });
    expect(await inSequence(2, () => "192.0.2.1")).toEqual({ wrong: 1, limited: 1 });
  });

  test("a password that another client proved is still a guess", async () => {
    for (const honest of ["192.0.2.9", null]) expect(await attempt(right, honest)).toEqual({ kind: "ok" });
    for (const guesser of ["192.0.2.1", "2001:db8:1:2::1", null]) {
      await inSequence(ATTEMPTS_WITHOUT_ADDRESS, () => guesser);
      expect((await attempt(right, guesser)).kind).toBe("limited");
    }
    expect(await attempt(right, "192.0.2.9")).toEqual({ kind: "ok" });
  });

  test("a tool that sends the right password on many requests at once is let in by one check", async () => {
    const derive = vi.spyOn(crypto.subtle, "deriveBits");
    expect(await kinds(Array.from({ length: 60 }, () => attempt(right, "192.0.2.1")))).toEqual({ ok: 60 });
    expect(derivations(derive)).toBe(1);
  });

  test("a tool with a wrong password on many requests at once makes one attempt", async () => {
    expect(await kinds(Array.from({ length: 60 }, () => attempt("wrong", "192.0.2.1")))).toEqual({ wrong: 60 });
    expect(await attempt(right, "192.0.2.1")).toEqual({ kind: "ok" });
  });

  test("when the first of those requests ends unanswered, one of the others takes over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
      const take = vi.spyOn(limits, "take").mockReturnValueOnce(new Promise(() => {}));
      void attempt(right, "192.0.2.1");
      while (take.mock.calls.length === 0) await nextTurn();
      const others = kinds(Array.from({ length: 60 }, () => attempt(right, "192.0.2.1")));
      const derive = vi.spyOn(crypto.subtle, "deriveBits");
      while (vi.getTimerCount() < 60) await nextTurn();
      vi.advanceTimersByTime(2_000);
      expect(await others).toEqual({ ok: 60 });
      expect(derivations(derive)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

test("requests with the same password do not queue one behind the other when counting is slow", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(limits, "take").mockImplementation(() => new Promise((_, reject) => { setTimeout(reject, 5_000, new Error("timeout")); }));
    const sent = kinds(Array.from({ length: 14 }, () => attempt("wrong", "192.0.2.1")));
    const done = vi.fn();
    void sent.then(done);
    for (let second = 0; second < 10; second++) {
      for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(1_000);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toHaveBeenCalledWith({ unavailable: 14 });
  } finally {
    vi.useRealTimers();
  }
});

describe("one asset", () => {
  const address = (i: number) => `198.51.${i >> 8}.${i & 255}`;

  test("many clients together have a limit, and another asset has its own", async () => {
    const sent = await kinds(Array.from({ length: ATTEMPTS_PER_ASSET + 100 }, (_, i) => attempt(`guess-${i}`, address(i))));
    expect(sent).toEqual({ wrong: ATTEMPTS_PER_ASSET, limited: 100 });
    expect((await attempt(right, "192.0.2.1")).kind).toBe("limited");
    expect(await attempt(right, "192.0.2.1", NOW, "b")).toEqual({ kind: "ok" });
  });

  test("one IPv6 site cannot use it up", async () => {
    const sent = await inSequence(ATTEMPTS_PER_ASSET, (i) => `2001:db8:1:${i.toString(16)}::1`);
    expect(sent).toEqual({ wrong: ATTEMPTS_PER_SITE, limited: ATTEMPTS_PER_ASSET - ATTEMPTS_PER_SITE });
    expect(await attempt(right, "2001:db8:2::1")).toEqual({ kind: "ok" });
    expect(await attempt(right, "192.0.2.1", NOW + 1)).toEqual({ kind: "ok" });
  });

  test.each(["192.0.2.1", "2001:db8:1:1::1"])("a client over its limit, %s, takes nothing from the others, not even for a moment", async (spent) => {
    await inSequence(ATTEMPTS_PER_CLIENT, () => spent);
    const take = vi.spyOn(limits, "take");
    expect((await attempt("one more", spent)).kind).toBe("limited");
    expect(take).toHaveBeenCalledOnce();
  });
});

describe("the count", () => {
  test("a guess that cannot be counted is not checked", async () => {
    const derive = vi.spyOn(crypto.subtle, "deriveBits");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(limits, "take").mockRejectedValue(new Error("database is locked"));
    expect(await attempt(right, "192.0.2.1")).toEqual({ kind: "unavailable" });
    expect(derivations(derive)).toBe(0);
    expect(log).toHaveBeenCalledOnce();
  });

  test("a right password stays right when its count cannot be given back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(limits, "refund").mockRejectedValue(new Error("database is locked"));
    expect(await attempt(right, "192.0.2.1")).toEqual({ kind: "ok" });
  });

  test("the database holds no address", async () => {
    await attempt("wrong", "192.0.2.1");
    await attempt("wrong", "2001:db8:1:2::3");
    const { rows } = await sql.execute("SELECT key FROM request_limits");
    expect(rows).toHaveLength(4);
    for (const { key } of rows) expect(key).toMatch(/^password:a(?::[0-9a-f]{64})?$/);
  });
});
