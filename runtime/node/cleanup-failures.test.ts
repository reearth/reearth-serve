// The scheduled cleanup when something fails, arrives late or has to wait
// (ADR-000), through the real routes, cron and SQLite stores.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { cleanupExpiredAssets, SubrequestBudget } from "../../core/cleanup/usecase";
import { initialHashState } from "../../core/compat/hash";
import type { BucketName, CredentialId, ObjectKey, UploadId, UploadPhase } from "../../core/compat/model";
import type { SqlClient } from "../../core/sql/port";
import { runCron } from "./cron";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const HOUR = 3_600_000;
let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let session: Record<string, string>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  app = createApp(runtime.deps);
  session = {};
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const tick = () => handleScheduled(runtime.deps);
const keys = async (prefix = "") => (await runtime.deps.storage.list(prefix)).keys;
const write = (key: string) => runtime.deps.storage.put(key, new Response("x").body!, "text/plain", 1);

async function api(method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) {
  const res = await app.fetch(new Request(`http://localhost${path}`, { method, body, headers: { ...session, ...headers } }));
  if (res.headers.get("X-Session-Id")) session = { "X-Session-Id": res.headers.get("X-Session-Id")! };
  return res;
}

async function upload(name: string, path = "/api/v1/assets") {
  const res = await api("POST", path, "archive", { "Content-Type": "application/x-tar", "Content-Length": "7", "X-Filename": name });
  expect(res.status).toBe(201);
  return await res.json() as { asset: { id: string }; version?: { id: string; jobId: string } };
}

const report = (jobId: string, body: object) =>
  api("POST", `/api/internal/jobs/${jobId}/status`, JSON.stringify(body), { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` });

describe("expired assets with a waiting extraction", () => {
  test("one whose version still has to be extracted is kept until that ends", async () => {
    const { asset } = await upload("a.bin");
    const { version } = await upload("b.tar", `/api/v1/assets/${asset.id}`);
    later(2 * HOUR);
    await tick();
    expect(await runtime.deps.metadata.find(asset.id)).not.toBeNull();

    await report(version!.jobId, { status: "completed", fileCount: 0 });
    later(24 * HOUR);
    await tick();
    expect(await runtime.deps.metadata.find(asset.id)).toBeNull();
    expect(await keys("assets/")).toEqual([]);
  });

  test("a running one keeps its asset, and a waiting job of another type does not", async () => {
    const running = await upload("a.bin");
    const { version } = await upload("b.tar", `/api/v1/assets/${running.asset.id}`);
    const other = await upload("c.bin");
    const { version: checked } = await upload("d.tar", `/api/v1/assets/${other.asset.id}`);
    const job = (await runtime.deps.jobs.find(checked!.jobId))!;
    await runtime.deps.jobs.save({ ...job, type: "integrity-verification" });
    await report(version!.jobId, { status: "running" });
    later(2 * HOUR);
    await tick();
    expect(await runtime.deps.metadata.find(running.asset.id)).not.toBeNull();
    expect(await runtime.deps.metadata.find(other.asset.id)).toBeNull();
  });

  test.each(["own", "version"])("a job that reports once more after it was given up does not keep its asset for ever (%s)", async (whose) => {
    const { asset } = await upload(whose === "own" ? "a.tar" : "a.bin");
    const jobId = whose === "own" ? asset.id : (await upload("b.tar", `/api/v1/assets/${asset.id}`)).version!.jobId;
    const job = (await runtime.deps.jobs.find(jobId))!;
    await runtime.deps.jobs.save({ ...job, status: "failed", retryCount: 6, retryFileCount: 0, retryExtractedSize: 0 });
    expect((await report(jobId, { status: "running" })).status).toBe(409);
    expect((await runtime.deps.jobs.find(jobId))?.status).toBe("failed");
    for (let i = 0; i < 3; i++) { later(25 * HOUR); await tick(); }
    expect(await runtime.deps.metadata.find(asset.id)).toBeNull();
  });

  test("a full page of them does not hold up an expired asset behind them", async () => {
    for (let i = 0; i < 100; i++) await upload(`w${i}.tar`);
    const { asset } = await upload("plain.bin");
    later(2 * HOUR);
    await tick();
    expect(await runtime.deps.metadata.find(asset.id)).toBeNull();
  });
});

test.each([{ message: "old" }, 7])("a job at its retry limit is closed when its stored error is %j", async (error) => {
  const { asset } = await upload("a.tar");
  const job = (await runtime.deps.jobs.find(asset.id))!;
  await runtime.deps.jobs.save({ ...job, status: "failed", retryCount: 5, error: error as unknown as string });
  later(1);
  await tick();
  expect(await runtime.deps.jobs.find(asset.id)).toMatchObject({ status: "failed", retryCount: 6, error: "Max retries (5) exceeded" });
});

describe("a store that refuses a prefix", () => {
  const refuse = (prefix: string) => {
    const list = runtime.deps.storage.list.bind(runtime.deps.storage);
    return vi.spyOn(runtime.deps.storage, "list").mockImplementation(async (p, o) => {
      if (p === prefix) throw new Error("refused");
      return list(p, o);
    });
  };

  test("the prefixes behind it are emptied, and it is tried again", async () => {
    await runtime.deps.pendingCleanup.add("assets/bad/");
    later(1);
    await runtime.deps.pendingCleanup.add("assets/good/");
    await write("assets/bad/x");
    await write("assets/good/x");
    const refusing = refuse("assets/bad/");
    await expect(tick()).rejects.toThrow(AggregateError);
    expect(await keys("assets/good/")).toEqual([]);

    refusing.mockRestore();
    await tick();
    expect(await keys("assets/")).toEqual([]);
  });

  test("more refused prefixes than one run takes do not hold up the others for ever", async () => {
    for (let i = 0; i < 50; i++) await runtime.deps.pendingCleanup.add(`assets/bad${i}/`);
    later(1);
    await runtime.deps.pendingCleanup.add("assets/good/");
    await write("assets/good/x");
    const list = runtime.deps.storage.list.bind(runtime.deps.storage);
    vi.spyOn(runtime.deps.storage, "list").mockImplementation(async (p, o) => {
      if (p?.startsWith("assets/bad")) throw new Error("refused");
      return list(p, o);
    });
    for (let i = 0; i < 2; i++) { later(1); await tick().catch(() => {}); }
    expect(await keys("assets/good/")).toEqual([]);
  });

  test("an expired asset it belongs to is gone at once, and its files as soon as the store lets them", async () => {
    const bad = await upload("bad.bin");
    const good = await upload("good.bin");
    later(2 * HOUR);
    const refusing = refuse(`assets/${bad.asset.id}/`);
    await expect(tick()).rejects.toThrow(AggregateError);
    expect(await runtime.deps.metadata.find(good.asset.id)).toBeNull();
    expect(await runtime.deps.metadata.find(bad.asset.id)).toBeNull();
    refusing.mockRestore();
    expect(await keys(`assets/${bad.asset.id}/`)).not.toEqual([]);

    await tick();
    expect(await keys("assets/")).toEqual([]);
  });

  test("a full page of refused expired assets does not hold up the one behind them", async () => {
    for (let i = 0; i < 100; i++) await upload(`bad${i}.bin`);
    later(1);
    const good = await upload("good.bin");
    later(2 * HOUR);
    const list = runtime.deps.storage.list.bind(runtime.deps.storage);
    vi.spyOn(runtime.deps.storage, "list").mockImplementation(async (p, o) => {
      if (p !== `assets/${good.asset.id}/`) throw new Error("refused");
      return list(p, o);
    });
    for (let i = 0; i < 3; i++) { later(1); await tick().catch(() => {}); }
    expect(await runtime.deps.metadata.find(good.asset.id)).toBeNull();
    expect(await keys(`assets/${good.asset.id}/`)).toEqual([]);
  });
});

describe("a cleanup step that fails", () => {
  test("the steps after it run, and the run still fails", async () => {
    const { asset } = await upload("a.bin");
    await runtime.deps.pendingCleanup.add("assets/queued/");
    await write("assets/queued/x");
    const recount = vi.spyOn(runtime.deps.usageLedger, "listScopes");
    const purge = vi.spyOn(runtime.deps.requestLimits, "purge");
    vi.spyOn(runtime.deps.writes, "deleteAsset").mockRejectedValue(new Error("database is down"));
    later(2 * HOUR);
    await expect(tick()).rejects.toThrow(AggregateError);
    expect(await runtime.deps.metadata.find(asset.id)).not.toBeNull();
    expect(await keys("assets/queued/")).toEqual([]);
    expect(recount).toHaveBeenCalled();
    expect(purge).toHaveBeenCalled();
  });

  test("the queues are drained all the same", async () => {
    await upload("a.bin");
    vi.spyOn(runtime.deps.compat, "sweepUploads").mockRejectedValue(new Error("database is down"));
    const receive = vi.spyOn(runtime.extractionQueue, "receive");
    await expect(runCron(runtime)).rejects.toThrow(AggregateError);
    expect(receive).toHaveBeenCalled();
  });
});

describe("what arrives while a prefix is emptied", () => {
  test.each(["completed", "job row gone"])("is deleted by a later run (%s)", async (how) => {
    const { asset } = await upload("a.tar");
    await report(asset.id, { status: "running" });
    vi.spyOn(runtime.deps.storage, "list").mockRejectedValueOnce(new Error("store is down"));
    await api("DELETE", `/api/v1/assets/${asset.id}`);
    if (how === "job row gone") await runtime.deps.jobs.delete(asset.id);
    const deleteMany = runtime.deps.storage.deleteMany!.bind(runtime.deps.storage);
    vi.spyOn(runtime.deps.storage, "deleteMany").mockImplementationOnce(async (batch) => {
      await deleteMany(batch);
      await write(`assets/${asset.id}/_archive/_log.txt`);
      await report(asset.id, { status: how === "completed" ? "completed" : "failed", fileCount: 1 });
    });
    await tick();
    expect(await keys(`assets/${asset.id}/`)).toHaveLength(1);
    await tick();
    expect(await keys(`assets/${asset.id}/`)).toEqual([]);
    expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);
  });
});

test.each([
  ["running", "asset"], ["failed", "asset"], ["running", "version"], ["failed", "version"],
])("a superseded run that reports %s after the end leaves nothing of a deleted %s", async (status, of) => {
  const { asset } = await upload("a.tar");
  await report(asset.id, { status: "completed", fileCount: 1 });
  const { version } = of === "version" ? await upload("b.tar", `/api/v1/assets/${asset.id}`) : {};
  const prefix = version ? `assets/${asset.id}/v/${version.id}/` : `assets/${asset.id}/`;
  const jobId = version?.jobId ?? asset.id;
  await report(jobId, { status: "completed", fileCount: 1 });
  await report(jobId, { status });
  expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);

  await api("DELETE", `/api/v1/assets/${asset.id}${version ? `/versions/${version.id}` : ""}`);
  await tick();
  expect(await keys(prefix)).toEqual([]);
  await write(`${prefix}files/late.txt`);
  expect((await report(jobId, { status })).status).toBe(409);
  await tick();
  expect(await keys(prefix)).toEqual([]);
});

test("a report that names an open presigned upload leaves its bytes alone", async () => {
  const id = "00112233aabbccdd";
  await runtime.deps.uploadSessions.save({ id, filename: "p.bin", contentType: "a/b", size: 1, createdAt: Date.now(), expiresAt: Date.now() + HOUR }, 3600);
  await write(`assets/${id}/p.bin`);
  expect((await report(id, { status: "failed" })).status).toBe(404);
  await tick();
  expect(await keys(`assets/${id}/`)).toHaveLength(1);
});

describe("what a commit wrote before its process ended", () => {
  const assetId = "ffeeddccbbaa9988";
  const versionId = "1122334455667788";
  const id = "s".repeat(32) as UploadId;
  const committing = (overwritingAssetId: string | null): UploadPhase => ({
    state: "committing", size: 1, hashState: initialHashState, parts: [], owner: null, owners: [{ assetId, versionId }], overwritingAssetId,
  });

  // The session is the only record of these bytes: a commit reserves no key in the ledger.
  test.each([
    ["a new object", null, `assets/${assetId}/k`],
    ["an overwrite", "0011223344556677", `assets/0011223344556677/v/${versionId}/k`],
  ])("is deleted once the session expired, also after a sweep that failed (%s)", async (_, overwriting, key) => {
    await runtime.deps.compat.createUpload({
      id, protocol: "gcs", bucket: "media" as BucketName, key: "k" as ObjectKey, credentialId: "c" as CredentialId, expiresAt: Date.now() - 1, revision: 0,
      phase: committing(overwriting), meta: { contentType: "a/b", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
    }, Date.now());
    await write(key);
    await write(`compat-staging/${id}/0`);
    await runtime.deps.pendingCleanup.add("assets/other/");
    vi.spyOn(runtime.deps.compat, "sweepUploads").mockRejectedValueOnce(new Error("database is down"));
    await expect(tick()).rejects.toThrow(AggregateError);
    expect(await keys()).toHaveLength(2);
    await tick();
    expect(await runtime.deps.compat.findUpload(id)).toBeNull();
    expect(await keys()).toEqual([]);
  });
});

test.each([
  ["took the expiry off", null],
  ["moved it later than the report does", 40 * 24 * HOUR],
])("a job report that read the asset before its owner %s keeps what the owner set", async (_, ahead) => {
  const { asset } = await upload("a.tar");
  const expiresAt = ahead === null ? 0 : Date.now() + ahead;
  const save = runtime.deps.writes.saveJob.bind(runtime.deps.writes);
  vi.spyOn(runtime.deps.writes, "saveJob").mockImplementationOnce(async (change) => {
    await runtime.deps.metadata.update(asset.id, { expiresAt });
    return save(change);
  });
  expect((await report(asset.id, { status: "completed", fileCount: 1 })).status).toBe(200);
  expect(await runtime.deps.metadata.find(asset.id)).toMatchObject({ status: "ready", expiresAt });
});

test("an archive version that arrives while its asset is being expired keeps the asset", async () => {
  const { asset } = await upload("a.bin");
  later(2 * HOUR);
  const remove = runtime.deps.writes.deleteAsset.bind(runtime.deps.writes);
  vi.spyOn(runtime.deps.writes, "deleteAsset").mockImplementationOnce(async (...args) => {
    await upload("b.tar", `/api/v1/assets/${asset.id}`);
    return remove(...args);
  });
  await tick();
  expect(await runtime.deps.metadata.find(asset.id)).not.toBeNull();
  expect(await keys(`assets/${asset.id}/`)).toHaveLength(2);
});

describe("an owner's delete", () => {
  test("does not take a prefix out of the queue that was queued again meanwhile", async () => {
    const { asset } = await upload("a.tar");
    await report(asset.id, { status: "running" });
    const remove = runtime.deps.writes.deleteAsset.bind(runtime.deps.writes);
    vi.spyOn(runtime.deps.writes, "deleteAsset").mockImplementationOnce(async (a) => {
      const done = await remove(a);
      later(20);
      return done;
    });
    const deleteMany = runtime.deps.storage.deleteMany!.bind(runtime.deps.storage);
    vi.spyOn(runtime.deps.storage, "deleteMany").mockImplementationOnce(async (batch) => {
      await deleteMany(batch);
      await write(`assets/${asset.id}/_archive/_log.txt`);
      await report(asset.id, { status: "completed", fileCount: 1 });
    });
    expect((await api("DELETE", `/api/v1/assets/${asset.id}`)).status).toBe(204);
    await tick();
    expect(await keys(`assets/${asset.id}/`)).toEqual([]);
  });
});

test("a report for an unknown job queues a prefix only when its ID can be an asset's", async () => {
  for (const id of ["short", "ABCDEF0123456789", "0123456789abcdef0", "..%2F..%2Fassets"]) {
    expect((await report(id, { status: "completed" })).status).toBe(404);
  }
  expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);
  await report("0123456789abcdef", { status: "completed" });
  expect(await runtime.deps.pendingCleanup.list(10)).toMatchObject([{ prefix: "assets/0123456789abcdef/" }]);
});

test("expired assets that cannot be deleted use up the budget of a run", async () => {
  for (let i = 0; i < 20; i++) await upload(`a${i}.bin`);
  later(2 * HOUR);
  const { deps } = runtime;
  const remove = vi.spyOn(deps.writes, "deleteAsset").mockRejectedValue(new Error("database is down"));
  vi.spyOn(deps.writes, "deleteExpiredAssets").mockRejectedValue(new Error("database is down"));
  await cleanupExpiredAssets(deps.metadata, deps.storage, deps.jobs, deps, { budget: new SubrequestBudget(40) });
  // 2 for each group and 3 for each asset. The last asset starts with at least 7 left.
  expect(remove).toHaveBeenCalledTimes(10);
});

test("a job that cannot be closed does not hold up the ones behind it", async () => {
  const ids: string[] = [];
  for (const name of ["a.tar", "b.tar"]) {
    const { asset } = await upload(name);
    ids.push(asset.id);
    const job = (await runtime.deps.jobs.find(asset.id))!;
    await runtime.deps.jobs.save({ ...job, status: "running", retryCount: 6, updatedAt: Date.now() + ids.length });
  }
  const save = runtime.deps.writes.saveJob.bind(runtime.deps.writes);
  vi.spyOn(runtime.deps.writes, "saveJob").mockImplementation(async (change) => {
    if (change.job.id === ids[0]) throw new Error("refused");
    return save(change);
  });
  later(25 * HOUR);
  await expect(tick()).rejects.toThrow(AggregateError);
  expect((await runtime.deps.jobs.find(ids[1]))?.status).toBe("failed");
});

test("a job at its limit with damaged meta stays as it is, and the others start again", async () => {
  const ids: string[] = [];
  for (const [name, retryCount] of [["a.tar", 6], ["b.tar", 0]] as const) {
    const { asset } = await upload(name);
    ids.push(asset.id);
    const job = (await runtime.deps.jobs.find(asset.id))!;
    await runtime.deps.jobs.save({ ...job, status: "failed", retryCount });
  }
  const { db } = runtime.deps.eventLog.store as unknown as { db: SqlClient };
  await db.execute("UPDATE jobs SET meta = '{damaged' WHERE id = ?1", [ids[0]]);
  const send = vi.spyOn(runtime.deps.extractionQueue!, "send").mockResolvedValue();
  await tick();
  expect(send.mock.calls.map(([{ jobId }]) => jobId)).toEqual([ids[1]]);
  expect((await db.execute("SELECT meta FROM jobs WHERE id = ?1", [ids[0]])).rows).toEqual([{ meta: "{damaged" }]);
});

describe("jobs that never settle, as many as one run takes,", () => {
  const PAGE = 50;
  const HEALTHY = "healthy";

  beforeEach(async () => {
    const old = Date.now() - 25 * HOUR;
    for (let i = 0; i <= PAGE; i++) {
      const id = i < PAGE ? `bad${i}` : HEALTHY;
      await runtime.deps.jobs.save({ id, assetId: id, type: "archive-extraction", status: "running", retryCount: 6, createdAt: old, updatedAt: old + i });
    }
  });
  const closed = async () => (await runtime.deps.jobs.find(HEALTHY))?.status === "failed";

  test("do not hold up the one behind them by failing", async () => {
    const save = runtime.deps.writes.saveJob.bind(runtime.deps.writes);
    const tried: string[] = [];
    vi.spyOn(runtime.deps.writes, "saveJob").mockImplementation(async (change) => {
      tried.push(change.job.id);
      if (change.job.id !== HEALTHY) throw new Error("refused");
      return save(change);
    });
    const run = async () => {
      tried.length = 0;
      await expect(tick()).rejects.toThrow(AggregateError);
      later(600_000);
      return [...tried];
    };
    const bad = Array.from({ length: PAGE }, (_, i) => `bad${i}`);
    expect(await run()).toEqual(bad);
    expect(await closed()).toBe(false);
    // The failing ones keep their turn as well: all but one, which chance picks, since they were tried together.
    const [first, ...others] = await run();
    expect(first).toBe(HEALTHY);
    expect(await closed()).toBe(true);
    const leftOut = bad.filter((id) => !others.includes(id));
    expect(leftOut).toHaveLength(1);
    const third = await run();
    expect(third[0]).toBe(leftOut[0]);
    expect([...third].sort()).toEqual([...bad].sort());
  });

  test("do not hold it up by ending the run", async () => {
    const save = runtime.deps.writes.saveJob.bind(runtime.deps.writes);
    let reached!: () => void;
    const first = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(runtime.deps.writes, "saveJob").mockImplementation(async (change) => {
      if (change.job.id === HEALTHY) return save(change);
      reached();
      // The process is stopped here: nothing after this job runs, not even a catch.
      return new Promise<never>(() => {});
    });
    void tick();
    await first;
    later(600_000);
    void tick();
    await vi.waitFor(async () => expect(await closed()).toBe(true));
  });

  test("do not hold up one in their own batch by ending the run", async () => {
    for (let i = 3; i < PAGE; i++) await runtime.deps.jobs.delete(`bad${i}`);
    const save = runtime.deps.writes.saveJob.bind(runtime.deps.writes);
    let settled!: () => void;
    vi.spyOn(runtime.deps.writes, "saveJob").mockImplementation(async (change) => {
      if (change.job.id === HEALTHY) await save(change);
      settled();
      return new Promise<never>(() => {});
    });
    // It comes before the three others in one run of four, so 200 runs all but never miss it.
    for (let run = 0; run < 200 && !(await closed()); run++) {
      const handled = new Promise<void>((resolve) => { settled = resolve; });
      void tick();
      await handled;
      later(600_000);
    }
    expect(await closed()).toBe(true);
  });

  test("do not hold it up when their message cannot be sent", async () => {
    for (let i = 0; i <= PAGE; i++) {
      const id = i < PAGE ? `bad${i}` : HEALTHY;
      await runtime.deps.metadata.save({
        id, filename: "f.tar", contentType: "application/x-tar", size: 1, createdAt: Date.now(), expiresAt: 0, status: "extracting", archiveFormat: "tar",
      }, 0);
      const job = (await runtime.deps.jobs.find(id))!;
      await runtime.deps.jobs.save({ ...job, retryCount: 0 });
    }
    const sent: string[] = [];
    vi.spyOn(runtime.deps.extractionQueue!, "send").mockImplementation(async ({ jobId }) => {
      if (jobId !== HEALTHY) throw new Error("queue refuses it");
      sent.push(jobId);
    });
    await tick();
    expect(sent).toEqual([]);
    later(600_000);
    await tick();
    expect(sent).toEqual([HEALTHY]);
  });
});
