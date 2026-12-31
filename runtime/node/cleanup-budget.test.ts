// How many calls one scheduled run makes with a backlog of everything, and how
// its steps share them (ADR-000). Cloudflare ends a run at its 1,000th. A tenth is
// left for the steps that this backlog gives nothing to do.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { NodeSqlClient } from "../../adapters/memory/sqlite-node";
import { handleScheduled } from "../../core/cleanup/handler";
import { drainPendingCleanups, SubrequestBudget } from "../../core/cleanup/usecase";
import type { BucketName, CredentialId, ObjectKey, UploadId } from "../../core/compat/model";
import type { Deps } from "../../core/types";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const LIMIT = 900;
const CLOUDFLARE_BUDGET = 700;
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const JOBS = 60;
let runtime: NodeRuntime;

const idOf = (kind: string, i: number) => kind + String(i).padStart(16 - kind.length, "0");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: "test-secret" });
  runtime.deps.limits = { subrequestBudget: CLOUDFLARE_BUDGET };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function backlog({ assets, ...job }: { status: "running" | "pending"; retryCount: number; assets: boolean }): Promise<void> {
  const { deps } = runtime;
  const write = (key: string) => deps.storage.put(key, new Response("x").body!, "text/plain", 1);
  for (let i = 0; i < 100; i++) {
    const id = idOf("a", i);
    await deps.metadata.save({
      id, filename: "f.bin", contentType: "a/b", size: 1, createdAt: NOW - HOUR, expiresAt: NOW - 1, status: "ready",
    }, 0);
    await write(`assets/${id}/f.bin`);
    await deps.pendingCleanup.add(`assets/${idOf("b", i)}/`);
    await write(`assets/${idOf("b", i)}/x`);
  }
  for (let i = 0; i < 80; i++) {
    await deps.compat.createUpload({
      id: String(i).padStart(32, "0") as UploadId, protocol: "gcs", bucket: "media" as BucketName, key: "k" as ObjectKey, credentialId: "c" as CredentialId,
      expiresAt: NOW - 1, revision: 0, meta: { contentType: "a/b", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
      phase: {
        state: "committing", size: 1, hashState: null, parts: [], owner: null, overwritingAssetId: "0011223344556677",
        owners: Array.from({ length: 20 }, (_, n) => ({ assetId: idOf("c", i * 100 + n), versionId: idOf("d", i * 100 + n) })),
      },
    }, NOW);
  }
  for (let i = 0; i < JOBS; i++) {
    if (assets) {
      await deps.metadata.save({
        id: idOf("e", i), filename: "f.zip", contentType: "application/zip", size: 1, createdAt: NOW, expiresAt: 0, status: "extracting", archiveFormat: "zip",
      }, 0);
      await write(`assets/${idOf("e", i)}/f.zip`);
    }
    await deps.jobs.save({ id: idOf("e", i), assetId: idOf("e", i), type: "archive-extraction", createdAt: NOW - 25 * HOUR, updatedAt: NOW - 25 * HOUR, ...job });
  }
}

function countCalls(): () => number {
  const { storage, extractionQueue } = runtime.deps;
  const spies = [
    vi.spyOn(NodeSqlClient.prototype, "execute"), vi.spyOn(NodeSqlClient.prototype, "batch"),
    ...(["put", "get", "head", "list", "delete", "deleteMany"] as const).map((name) => vi.spyOn(storage, name as "put")),
    vi.spyOn(extractionQueue!, "send").mockResolvedValue(),
  ];
  return () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
}

test.each([
  ["out of retries", { status: "running", retryCount: 6, assets: true }],
  ["whose asset is gone", { status: "pending", retryCount: 0, assets: false }],
] as const)("a run stays under the limit with jobs %s, and the next ones settle every job", async (_, job) => {
  await backlog(job);
  const calls = countCalls();
  for (let run = 0; run < 4; run++) {
    const before = calls();
    await handleScheduled(runtime.deps);
    expect(calls() - before).toBeLessThan(LIMIT);
    vi.setSystemTime(Date.now() + 600_000);
  }
  for (let i = 0; i < JOBS; i++) expect((await runtime.deps.jobs.find(idOf("e", i)))?.status).toBe("failed");
});

const db = () => (runtime.deps.eventLog.store as unknown as { db: NodeSqlClient }).db;
const expired = async () => (await db().execute("SELECT id FROM assets WHERE expires_at > 0 ORDER BY id")).rows.map(({ id }) => id);

async function expire(run: number, count: number): Promise<void> {
  const { deps } = runtime;
  for (let i = 0; i < count; i++) {
    const id = idOf("a", run * 1000 + i);
    await deps.metadata.save({
      id, filename: "f.zip", contentType: "application/zip", size: 1, createdAt: Date.now() - HOUR, expiresAt: Date.now() - 1, status: "ready",
    }, 0);
    await deps.storage.put(`assets/${id}/f.zip`, new Response("x").body!, "application/zip", 1);
  }
}

test.each([45, 900])("with more work than a run can do in every step and %i queued prefixes, each step still moves on in every run", async (prefixes) => {
  const { deps } = runtime;
  const put = (key: string) => deps.storage.put(key, new Response("x").body!, "text/plain", 1);
  for (let i = 0; i < prefixes; i++) {
    await deps.pendingCleanup.add(`assets/${idOf("b", i)}/`);
    await put(`assets/${idOf("b", i)}/x`);
  }
  for (let i = 0; i < 300; i++) {
    await deps.projects.save({ id: `p${i}`, name: "p", createdAt: 1, updatedAt: 1, ownerId: "u" });
    await db().execute("INSERT INTO storage_usage (scope, total_size, asset_count, updated_at) VALUES (?1, 5, 1, 1)", [`project:p${i}`]);
    await put(`blobs/s/${i}/x`);
  }
  deps.compatUpstreams = { maxImportBytes: 1 } as Deps["compatUpstreams"];
  deps.compatNotice = {} as Deps["compatNotice"];
  const imports = vi.spyOn(deps.compat.imports, "claim").mockResolvedValue(null);
  // Expiry at its dearest: every group is refused, and its assets go one by one.
  vi.spyOn(deps.writes, "deleteExpiredAssets").mockRejectedValue(new Error("refused"));
  const notices = vi.spyOn(deps.compat.notices, "claim").mockResolvedValue({ messageId: "m", attempts: 0 } as never);
  vi.spyOn(deps.compat.notices, "settle").mockResolvedValue(undefined as never);
  vi.setSystemTime(NOW + 48 * HOUR);

  const left = async () => ({
    queued: (await deps.pendingCleanup.list(1000)).length,
    orphans: (await deps.storage.list("blobs/", { limit: 1000 })).keys.length,
    counters: (await db().execute("SELECT scope FROM storage_usage WHERE total_size = 5")).rows.length,
    imports: -imports.mock.calls.length,
    notices: -notices.mock.calls.length,
  });
  let before = await left();
  for (let run = 0; run < 3; run++) {
    await expire(run, 150);
    await handleScheduled(deps);
    const after = await left();
    for (const step of Object.keys(after) as (keyof typeof after)[]) expect(after[step], `${step} in run ${run}`).toBeLessThan(before[step]);
    // Not just the few calls that expiry could not use.
    expect(before.queued - after.queued).toBeGreaterThanOrEqual(10);
    before = after;
    vi.setSystemTime(Date.now() + 600_000);
  }
  expect(await expired()).not.toEqual([]);
});

/** Pretends that `prefix` holds `count` objects, and returns how many are left. */
function fill(prefix: string, count: number): () => number {
  const { storage } = runtime.deps;
  let left = count;
  const list = storage.list.bind(storage);
  const deleteMany = storage.deleteMany!.bind(storage);
  vi.spyOn(storage, "list").mockImplementation(async (at, options) => at === prefix
    ? { keys: Array.from({ length: Math.min(1000, left) }, (_, i) => prefix + i), cursor: left > 1000 ? "more" : undefined }
    : list(at, options));
  vi.spyOn(storage, "deleteMany").mockImplementation(async (keys) => {
    if (keys[0]?.startsWith(prefix)) left -= keys.length;
    else await deleteMany(keys);
  });
  return () => left;
}

test("a delete of very many files does not hold up those behind it, and gets what they leave", async () => {
  const { deps } = runtime;
  const left = fill("assets/large/", 1_000_000);
  await deps.pendingCleanup.add("assets/large/");
  vi.setSystemTime(Date.now() + 1);
  for (let i = 0; i < 99; i++) await deps.pendingCleanup.add(`assets/${idOf("b", i)}/`);

  await handleScheduled(deps);
  expect(await deps.pendingCleanup.list(200)).toMatchObject([{ prefix: "assets/large/" }]);
  expect(left()).toBeLessThan(900_000);

  for (let run = 0; run < 5; run++) await handleScheduled(deps);
  expect(left()).toBe(0);
  expect(await deps.pendingCleanup.list(200)).toEqual([]);
});

test("a hundred very large deletes do not hold up the one behind them", async () => {
  const { deps } = runtime;
  neverEmpty("assets/large");
  for (let i = 0; i < 100; i++) await deps.pendingCleanup.add(`assets/large${i}/`);
  vi.setSystemTime(Date.now() + 1);
  await deps.pendingCleanup.add("assets/small/");

  let runs = 0;
  while ((await deps.pendingCleanup.list(200)).some(({ prefix }) => prefix === "assets/small/") && runs < 10) {
    vi.setSystemTime(Date.now() + 600_000);
    await handleScheduled(deps);
    runs++;
  }
  expect(runs).toBeGreaterThan(0);
  expect(runs).toBeLessThanOrEqual(5);
});

/** Every prefix that starts with `prefix` holds more objects than any run deletes. */
function neverEmpty(prefix: string): void {
  const { storage } = runtime.deps;
  const list = storage.list.bind(storage);
  vi.spyOn(storage, "list").mockImplementation(async (at, options) => at.startsWith(prefix)
    ? { keys: [`${at}x`], cursor: "more" }
    : list(at, options));
}

test.each([1, 30, 60])("%i very large deletes leave the steps after them their calls", async (count) => {
  const { deps } = runtime;
  neverEmpty("assets/large");
  for (let i = 0; i < count; i++) await deps.pendingCleanup.add(`assets/large${i}/`);
  for (let calls = 400; calls < 425; calls++) {
    const budget = new SubrequestBudget(calls + 100);
    budget.hold(100);
    await drainPendingCleanups(deps.storage, deps.pendingCleanup, budget, { maxPrefixes: 200 });
    expect(budget.spent).toBeLessThanOrEqual(calls);
  }
  expect(await deps.pendingCleanup.list(200)).toHaveLength(count);
});

test("prefixes that the store always refuses slow expiry down only by the calls they take", async () => {
  const { deps } = runtime;
  const list = deps.storage.list.bind(deps.storage);
  vi.spyOn(deps.storage, "list").mockImplementation(async (at, options) => {
    if (at.startsWith("assets/bad")) throw new Error("refused");
    return list(at, options);
  });
  for (let i = 0; i < 60; i++) await deps.pendingCleanup.add(`assets/bad${i}/`);
  for (let run = 0; run < 3; run++) {
    await expire(run, 50);
    vi.setSystemTime(Date.now() + 600_000);
    await handleScheduled(deps).catch(() => {});
    expect(await expired()).toEqual([]);
  }
});

test.each([
  ["archives of 30,000 files expire", 30, 30_000, 0],
  ["uploads end", 100, 1, 80],
])("the queue stays short and an owner's delete is done within a few runs while many %s", async (_, archives, files, uploads) => {
  const { deps } = runtime;
  const { storage } = deps;
  const list = storage.list.bind(storage);
  const deleteMany = storage.deleteMany!.bind(storage);
  const left = new Map<string, number>();
  vi.spyOn(storage, "list").mockImplementation(async (at, options) => {
    const count = left.get(at);
    if (count === undefined) return list(at, options);
    return { keys: Array.from({ length: Math.min(1000, count) }, (_, i) => at + i), cursor: count > 1000 ? "more" : undefined };
  });
  vi.spyOn(storage, "deleteMany").mockImplementation(async (keys) => {
    const at = keys[0]?.slice(0, keys[0].lastIndexOf("/") + 1);
    const count = left.get(at);
    if (count === undefined) return deleteMany(keys);
    left.set(at, count - keys.length);
  });
  let waited = 0;
  for (let run = 0; run < 24; run++) {
    await expire(run, archives);
    for (let i = 0; i < archives; i++) left.set(`assets/${idOf("a", run * 1000 + i)}/`, files);
    for (let i = 0; i < uploads; i++) await deps.pendingCleanup.add(`compat-staging/${run}-${i}/`);
    const own = `assets/${idOf("b", run)}/`;
    if (run % 8 === 0) await deps.pendingCleanup.add(own);
    vi.setSystemTime(Date.now() + 600_000);
    await handleScheduled(deps);
    const queue = (await deps.pendingCleanup.list(1000)).map(({ prefix }) => prefix);
    expect(queue.length).toBeLessThan(250);
    waited = queue.some((prefix) => prefix.startsWith("assets/b")) ? waited + 1 : 0;
    expect(waited).toBeLessThan(6);
  }
});

test("an expired asset with very many files does not hold up the other expired ones", async () => {
  const { deps } = runtime;
  await expire(0, 40);
  const left = fill(`assets/${idOf("a", 0)}/`, 1_000_000);

  await handleScheduled(deps);
  expect(await expired()).toEqual([]);
  for (let run = 0; run < 5; run++) await handleScheduled(deps);
  expect(left()).toBe(0);
});

test("a run logs how much still waits and for how long, and nothing when nothing does", async () => {
  const { deps } = runtime;
  const lines = () => vi.mocked(console.warn).mock.calls.map(([line]) => String(line)).filter((line) => line.includes("still wait"));
  neverEmpty("assets/large");
  await deps.pendingCleanup.add("assets/large/");
  await expire(0, 150);
  vi.setSystemTime(Date.now() + 30 * 60_000);
  await handleScheduled(deps);
  const { length: left } = await expired();
  expect(left).toBeGreaterThan(0);
  expect(lines()).toEqual([
    `Cleanup: ${left} expired assets still wait, the oldest for 30 minutes`,
    "Cleanup: 1 queued prefixes still wait, the oldest for 0 minutes since it was queued or last tried",
  ]);

  vi.mocked(console.warn).mockClear();
  await deps.pendingCleanup.remove(["assets/large/"], Date.now());
  await handleScheduled(deps);
  await handleScheduled(deps);
  vi.mocked(console.warn).mockClear();
  // Not waiting for a run: its archive is still to be extracted.
  await expire(1, 1);
  await deps.jobs.save({ id: idOf("a", 1000), assetId: idOf("a", 1000), type: "archive-extraction", status: "pending", createdAt: Date.now(), updatedAt: Date.now(), retryCount: 0 });
  await handleScheduled(deps);
  expect(lines()).toEqual([]);
});
