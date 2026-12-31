// Expired assets, against the real rows of SQLite and of the Workers runtime's D1.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { D1SqlClient } from "../../adapters/cloudflare/sql";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { EventRecorder } from "../../adapters/sql/events";
import { recordingStores } from "../../adapters/sql/recording-stores";
import { SqlCleanupPendingStore, SqlJobStore, SqlProjectStore } from "../../adapters/sql/stores";
import type { AssetMetadata } from "../../core/asset/model";
import type { OriginalSource } from "../../core/asset/repository";
import { originalKey, type BlobRefKey } from "../../core/blob/model";
import type { SiteHost } from "../../core/site/repository";
import type { SqlClient } from "../../core/sql/port";
import { cleanupExpiredAssets, drainPendingCleanups, SubrequestBudget } from "../../core/cleanup/usecase";

vi.setConfig({ testTimeout: 60_000 });

const HOUR = 3_600_000;
const SHA = "ab".repeat(32);
const BLOB: BlobRefKey = { key: `blobs/ws1/${SHA}/one`, scope: "ws1", sha256: SHA };

let platform: PlatformProxy<{ DB: D1Database }>;
let directory: string;
let tables: string[];

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "serve-expiry-d1-"));
  const configPath = join(directory, "wrangler.json");
  writeFileSync(configPath, JSON.stringify({
    name: "t", compatibility_date: "2025-03-10", d1_databases: [{ binding: "DB", database_name: "t", database_id: "t" }],
  }));
  platform = await getPlatformProxy({ configPath, persist: false });
  const { DB } = platform.env;
  for (const file of readdirSync(DOMAIN_MIGRATIONS.dir).filter((name) => name.endsWith(".sql")).sort()) {
    const statements = readFileSync(join(DOMAIN_MIGRATIONS.dir, file), "utf8").replace(/^\s*--.*$/gm, "").split(/;\s*$/m);
    await DB.batch(statements.filter((s) => s.trim() !== "").map((s) => DB.prepare(s)));
  }
  const { rows } = await new D1SqlClient(DB).execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\' ORDER BY name");
  tables = rows.map(({ name }) => String(name));
}, 60_000);
afterAll(async () => {
  await platform.dispose();
  rmSync(directory, { recursive: true });
});
beforeEach(() => {
  for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const engines: Record<string, () => Promise<SqlClient>> = {
  SQLite: async () => createSqliteClient(),
  D1: async () => {
    const db = new D1SqlClient(platform.env.DB);
    await db.batch([{ sql: "PRAGMA defer_foreign_keys = ON" }, ...[...tables, "sqlite_sequence"].map((table) => ({ sql: `DELETE FROM ${table}` }))]);
    return db;
  },
};

async function world(open: () => Promise<SqlClient>) {
  const db = await open();
  const storage = new MemoryFileStorage();
  const stores = recordingStores(db, new EventRecorder(db, { webhooks: true }));
  const jobs = new SqlJobStore(db);
  const projects = new SqlProjectStore(db);
  const pendingCleanup = new SqlCleanupPendingStore(db);
  const blobRefs = new SqlBlobRefStore(db);
  await projects.save({ id: "p1", name: "P", createdAt: 1, updatedAt: 1, ownerId: "u", workspaceId: "ws1" });
  await projects.save({ id: "p2", name: "P", createdAt: 1, updatedAt: 1, ownerId: "u" });
  await db.execute(
    `INSERT INTO webhook_endpoints (id, project_id, url, events, secret, enabled, created_at, updated_at)
     VALUES ('wh_1', 'p1', 'https://hooks.example.com/', '["asset.*","site_host.*"]', 's', 1, 1, 1)`,
  );

  const scopesOf = (projectId?: string) => projectId === "p1" ? ["project:p1", "workspace:ws1"] : projectId ? [`project:${projectId}`] : ["anonymous"];
  const put = (key: string) => storage.put(key, new Response("x").body!, "text/plain", 1);
  let copies = 0;
  async function original(blob: boolean): Promise<OriginalSource | undefined> {
    if (!blob) return undefined;
    if (!(await blobRefs.find(BLOB.key))) {
      await blobRefs.reserve(BLOB, 1);
      await put(BLOB.key);
      return { kind: "written", ref: BLOB };
    }
    const reservation = { ...BLOB, key: `blobs/ws1/${SHA}/unused${copies++}` };
    await blobRefs.reserve(reservation, 1);
    return { kind: "shared", ref: BLOB, reservation: reservation.key };
  }
  async function add(id: string, { blob = false, ...over }: Partial<AssetMetadata> & { blob?: boolean } = {}) {
    const asset: AssetMetadata = {
      id, filename: "f.txt", contentType: "text/plain", size: 10, createdAt: 1, expiresAt: 2, projectId: "p1", jobId: id,
      ...(blob && { sha256: SHA, integrity: "verified", blobKey: BLOB.key }), ...over,
    };
    await stores.writes.createAsset({
      asset, usageScopes: scopesOf(asset.projectId), original: await original(blob),
      job: { id, assetId: id, type: "archive-extraction", status: "completed", createdAt: 1, updatedAt: 1 },
    });
    await put(blob ? `assets/${id}/files/x` : originalKey(asset));
    return asset;
  }
  async function addVersion(id: string, assetId: string, { blob = false, extracting = false, createdAt = 1 } = {}) {
    await stores.writes.createVersion({
      version: {
        id, assetId, version: 0, filename: "f.txt", contentType: "text/plain", size: 7, createdAt,
        ...(blob && { sha256: SHA, integrity: "verified", blobKey: BLOB.key }),
      },
      usageScopes: scopesOf("p1"), original: await original(blob),
      ...(extracting && { job: { id, assetId, versionId: id, type: "archive-extraction", status: "pending", createdAt: 1, updatedAt: 1 } }),
    });
    await put(`assets/${assetId}/v/${id}/f.txt`);
  }
  const deps = { ...stores, storage, jobs, projects, pendingCleanup };
  return {
    ...deps, db, blobRefs, add, addVersion, put,
    expire: (budget = new SubrequestBudget(700)) => cleanupExpiredAssets(deps.metadata, storage, jobs, deps, { budget }),
    drain: () => drainPendingCleanups(storage, pendingCleanup, new SubrequestBudget(700)),
    jobIds: async () => (await db.execute("SELECT id FROM jobs ORDER BY id")).rows.map(({ id }) => id),
    ids: async () => (await db.execute("SELECT id FROM assets ORDER BY id")).rows.map(({ id }) => id),
    keys: async () => (await storage.list("")).keys.sort(),
    queued: async () => (await db.execute("SELECT prefix FROM cleanup_pending ORDER BY prefix")).rows.map(({ prefix }) => prefix),
    usage: async () => Object.fromEntries((await db.execute("SELECT * FROM storage_usage ORDER BY scope")).rows.map((r) => [r.scope, [r.total_size, r.asset_count]])),
    references: async () => (await blobRefs.find(BLOB.key))?.refCount,
    deleted: async () => (await db.execute("SELECT asset_id FROM events WHERE type = 'asset.deleted' ORDER BY asset_id")).rows.map(({ asset_id }) => asset_id),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Runs `change` after a group was read and before its rows are written. */
function beforeWrite({ writes }: World, change: () => Promise<unknown>): void {
  const write = writes.deleteExpiredAssets.bind(writes);
  vi.spyOn(writes, "deleteExpiredAssets").mockImplementationOnce(async (input) => {
    await change();
    return write(input);
  });
}

const host = (hostname: string, assetId: string, kind: SiteHost["kind"]): SiteHost => ({
  hostname, assetId, projectId: "p1", kind, verifiedAt: 1, disabledAt: null, previews: false, releasedAt: null, createdAt: 1, createdBy: "u",
  verificationToken: null, certificateStatus: null,
});

/** One of everything that a delete touches. */
async function furnish(w: World): Promise<void> {
  await w.add("a1");
  await w.add("a2", { blob: true });
  await w.add("a3", { blob: true });
  await w.addVersion("v1", "a3", { blob: true });
  await w.addVersion("v2", "a3");
  await w.addVersion("v3", "a3", { createdAt: Date.now() });
  await w.add("a4", { projectId: "p2", createdAt: Date.now() });
  await w.add("a5", { projectId: undefined, sessionId: "s" });
  await w.add("live", { blob: true, expiresAt: 0 });
  await w.siteHosts.insert(host("a1.sites.test", "a1", "subdomain"));
  await w.siteHosts.insert(host("maps.example.com", "a2", "custom"));
  await w.siteHosts.insert(host("live.example.com", "live", "custom"));
  await w.db.batch([
    { sql: "INSERT INTO compat_buckets (name, project_id, mount_rule, created_at, default_object_access, upstream) VALUES ('media', 'p1', 'off', 1, 'public', '{}')" },
    { sql: "INSERT INTO compat_bindings (bucket, key, binding, asset_id, claimed_at, claim_token) VALUES ('media', 'k', 'object', 'a1', 1, 't'), ('media', 'l', 'object', 'live', 1, 't')" },
    { sql: "INSERT INTO blob_refs (key, ref_count, state, zero_since, created_at, updated_at) VALUES ('assets/a1/f.txt', 0, 'retired', 5, 1, 1)" },
  ]);
}

/** Every row, without times and random IDs, which two runs cannot share. */
async function rows(w: World): Promise<Record<string, unknown[]>> {
  const dump: Record<string, unknown[]> = {};
  for (const table of tables) {
    const { rows } = await w.db.execute(`SELECT * FROM ${table} ORDER BY 1`);
    dump[table] = rows
      .map((row) => JSON.stringify(row).replace(/evt_[0-9a-f]+|whd_[0-9a-f]+/g, "id").replace(/\b1[789]\d{11}\b/g, "time"))
      .sort();
  }
  return dump;
}

describe.each(Object.entries(engines))("expired assets on %s", (_, open) => {
  test("a group leaves the rows, events and files that one by one leaves", async () => {
    const oneByOne = await world(open);
    await furnish(oneByOne);
    vi.spyOn(oneByOne.writes, "deleteExpiredAssets").mockRejectedValue(new Error("refused"));
    await oneByOne.expire();
    const [expectedRows, expectedKeys] = [await rows(oneByOne), await oneByOne.keys()];

    const w = await world(open);
    await furnish(w);
    const alone = vi.spyOn(w.writes, "deleteAsset");
    const { deletedAssets, failures } = await w.expire();

    expect(alone).not.toHaveBeenCalled();
    expect([...deletedAssets].sort()).toEqual(["a1", "a2", "a3", "a4", "a5"]);
    expect(failures).toEqual([]);
    expect(await rows(w)).toEqual(expectedRows);
    expect(await w.keys()).toEqual(expectedKeys);
    expect(await w.ids()).toEqual(["live"]);
    expect(await w.keys()).toEqual(["assets/live/files/x", BLOB.key]);
    expect(await w.references()).toBe(1);
    expect(await w.usage()).toEqual({ anonymous: [0, 0], "project:p1": [10, 1], "project:p2": [0, 0], "workspace:ws1": [10, 1] });
    expect(await w.queued()).toEqual([]);
    expect(await w.jobIds()).toEqual(["live"]);
    // Where an upload URL may still write. The one of v2 ended long ago.
    const retired = (await w.db.execute("SELECT key, zero_since FROM blob_refs WHERE state = 'retired' AND key LIKE 'assets/%' ORDER BY key")).rows;
    expect(retired.map(({ key }) => key)).toEqual(["assets/a1/f.txt", "assets/a3/v/v3/f.txt", "assets/a4/f.txt", "assets/a5/f.txt"]);
    for (const { key, zero_since } of retired) {
      if (/v3|a4/.test(String(key))) expect(Number(zero_since), String(key)).toBeGreaterThan(Date.now() + HOUR / 2);
    }
    expect((await w.db.execute("SELECT hostname FROM site_hosts WHERE released_at IS NULL")).rows).toEqual([{ hostname: "live.example.com" }]);
    expect((await w.db.execute("SELECT event_type, COUNT(*) AS n FROM webhook_deliveries WHERE event_type IN ('asset.deleted', 'site_host.released') GROUP BY 1 ORDER BY 1")).rows)
      .toEqual([{ event_type: "asset.deleted", n: 3 }, { event_type: "site_host.released", n: 2 }]);
  });

  test.each<[string, (w: World) => Promise<unknown>]>([
    ["extended", (w) => w.metadata.update("a2", { expiresAt: Date.now() + HOUR })],
    ["kept for good", (w) => w.metadata.update("a2", { expiresAt: 0 })],
    ["given a version to extract", (w) => w.addVersion("v1", "a2", { extracting: true })],
    ["extracted again", async (w) => w.jobs.save({ ...(await w.jobs.find("a2"))!, status: "running" })],
  ])("an asset of the group that is %s after it was read stays whole, and the others go", async (_, change) => {
    const w = await world(open);
    for (const id of ["a1", "a2", "a3"]) await w.add(id, { blob: id !== "a1" });
    let whole: unknown;
    const ofA2 = async () => [
      await w.metadata.find("a2"), await w.jobs.find("a2"), await w.usage(), await w.references(), (await w.keys()).filter((key) => key.startsWith("assets/a2/")),
    ];
    beforeWrite(w, async () => { await change(w); whole = await ofA2(); });

    const { deletedAssets, failures } = await w.expire();

    expect([...deletedAssets].sort()).toEqual(["a1", "a3"]);
    expect(failures).toEqual([]);
    expect(await w.ids()).toEqual(["a2"]);
    const [asset, job, usage, references, keys] = await ofA2();
    const total = (whole as [unknown, unknown, Record<string, [number, number]>])[2]["project:p1"][0];
    expect([asset, job, keys]).toEqual([(whole as unknown[])[0], (whole as unknown[])[1], (whole as unknown[])[4]]);
    expect(usage).toEqual({ "project:p1": [total - 20, 1], "workspace:ws1": [total - 20, 1] });
    expect(references).toBe(1);
    expect(await w.storage.head(BLOB.key)).not.toBeNull();
    expect(await w.queued()).toEqual([]);
    expect(await w.deleted()).toEqual(["a1", "a3"]);
  });

  test("an asset of the group without a project or an owner that is extended after it was read stays", async () => {
    const w = await world(open);
    for (const id of ["a1", "a2"]) await w.add(id, { projectId: undefined });
    beforeWrite(w, () => w.metadata.update("a2", { expiresAt: Date.now() + HOUR }));
    expect(await w.expire()).toMatchObject({ deletedAssets: ["a1"], failures: [] });
    expect(await w.ids()).toEqual(["a2"]);
    expect(await w.keys()).toEqual(["assets/a2/f.txt"]);
    expect(await w.usage()).toEqual({ anonymous: [10, 1] });
  });

  test("an asset of the group that its owner deletes after it was read is counted once", async () => {
    const w = await world(open);
    for (const id of ["a1", "a2", "live"]) await w.add(id, { blob: true, expiresAt: id === "live" ? 0 : 2 });
    beforeWrite(w, async () => w.writes.deleteAsset({
      asset: (await w.metadata.find("a2"))!, usageScopes: ["project:p1", "workspace:ws1"], cleanupPrefix: "assets/a2/", queuedAt: Date.now(),
    }));
    expect((await w.expire()).deletedAssets).toEqual(["a1"]);
    await w.drain();
    expect(await w.jobIds()).toEqual(["live"]);
    expect(await w.ids()).toEqual(["live"]);
    expect(await w.usage()).toEqual({ "project:p1": [10, 1], "workspace:ws1": [10, 1] });
    expect(await w.references()).toBe(1);
    expect(await w.deleted()).toEqual(["a1", "a2"]);
    expect(await w.keys()).toEqual(["assets/live/files/x", BLOB.key]);
    expect(await w.queued()).toEqual([]);
  });

  test("a version that arrives after the group was read goes with its asset", async () => {
    const w = await world(open);
    for (const id of ["a1", "a2"]) await w.add(id, { blob: true });
    beforeWrite(w, () => w.addVersion("v1", "a2", { blob: true }));
    await w.expire();
    expect(await w.ids()).toEqual([]);
    expect(await w.usage()).toEqual({ "project:p1": [0, 0], "workspace:ws1": [0, 0] });
    expect(await w.references()).toBe(0);
    expect(await w.keys()).toEqual([BLOB.key]);
  });

  test("two runs at the same time delete each asset once and leave nothing", async () => {
    const w = await world(open);
    for (let i = 0; i < 45; i++) await w.add(`a${i}`, { blob: i % 2 === 0 });
    await w.add("live", { blob: true, expiresAt: 0 });
    const runs = await Promise.all([w.expire(), w.expire()]);
    expect(runs.flatMap(({ deletedAssets }) => deletedAssets).sort()).toEqual(Array.from({ length: 45 }, (_, i) => `a${i}`).sort());
    await w.drain();
    expect(await w.ids()).toEqual(["live"]);
    expect(await w.usage()).toEqual({ "project:p1": [10, 1], "workspace:ws1": [10, 1] });
    expect(await w.references()).toBe(1);
    expect(await w.deleted()).toHaveLength(45);
    expect(await w.keys()).toEqual(["assets/live/files/x", BLOB.key]);
    expect(await w.queued()).toEqual([]);
  });

  test.each<[string, (w: World) => [object, string]]>([
    ["after the rows", (w) => [w.jobs, "deleteEnded"]],
    ["after some listings", (w) => [w.storage, "list"]],
    ["before the files", (w) => [w.storage, "deleteMany"]],
    ["before the prefixes leave the queue", (w) => [w.pendingCleanup, "remove"]],
  ])("a run that is cut off %s is finished by a later one", async (_, at) => {
    const w = await world(open);
    for (const id of ["a1", "a2", "a3"]) await w.add(id);
    const [target, name] = at(w);
    let reached!: () => void;
    const cut = new Promise<void>((resolve) => { reached = resolve; });
    // Nothing after this call runs, not even a catch.
    const stop = vi.spyOn(target as Record<string, () => Promise<unknown>>, name).mockImplementation(() => {
      reached();
      return new Promise<never>(() => {});
    });
    void w.expire();
    await cut;
    stop.mockRestore();
    expect(await w.ids()).toEqual([]);
    expect(await w.queued()).toEqual(["assets/a1/", "assets/a2/", "assets/a3/"]);

    await w.expire();
    await w.drain();
    expect(await w.keys()).toEqual([]);
    expect(await w.queued()).toEqual([]);
  });
});

const sqlite = () => world(engines.SQLite);

test.each(["p1", undefined])("an asset of project %s extended just before its rows would go keeps its bytes", async (projectId) => {
  const w = await sqlite();
  await w.add("a1", { projectId });
  const remove = w.writes.deleteAsset.bind(w.writes);
  vi.spyOn(w.writes, "deleteAsset").mockImplementationOnce(async (input) => {
    await w.metadata.update("a1", { expiresAt: Date.now() + HOUR });
    return remove(input);
  });
  expect((await w.expire()).deletedAssets).toEqual([]);
  expect(await w.ids()).toEqual(["a1"]);
  expect(await w.keys()).toEqual(["assets/a1/f.txt"]);
});

test("an asset whose rows cannot be written holds up no other, in its group or behind it", async () => {
  const w = await sqlite();
  for (let i = 0; i < 60; i++) await w.add(`a${i}`);
  await w.db.execute("CREATE TRIGGER t BEFORE DELETE ON assets WHEN OLD.id = 'a3' BEGIN SELECT RAISE(ABORT, 'refused'); END");
  const { deletedAssets, failures } = await w.expire();
  expect(deletedAssets).toHaveLength(59);
  expect(failures).toHaveLength(1);
  expect(await w.ids()).toEqual(["a3"]);
  expect(await w.keys()).toEqual(["assets/a3/f.txt"]);
  expect(await w.queued()).toEqual([]);
});

test("a group whose write was applied, but whose answer was lost, leaves no file without a record and no job", async () => {
  const w = await sqlite();
  for (const id of ["a1", "a2", "a3"]) await w.add(id);
  const write = w.writes.deleteExpiredAssets.bind(w.writes);
  vi.spyOn(w.writes, "deleteExpiredAssets").mockImplementationOnce(async (input) => {
    await write(input);
    throw new Error("connection lost");
  });
  const calls = [vi.spyOn(w.db, "execute"), vi.spyOn(w.db, "batch")];
  const budget = new SubrequestBudget(700);
  await w.expire(budget);
  expect(budget.spent).toBe(calls.reduce((sum, { mock }) => sum + mock.calls.length, 0));
  expect(await w.jobIds()).toEqual([]);
  expect(await w.usage()).toEqual({ "project:p1": [0, 0], "workspace:ws1": [0, 0] });
  expect(await w.queued()).toEqual(["assets/a1/", "assets/a2/", "assets/a3/"]);
  await w.drain();
  expect(await w.keys()).toEqual([]);
});

test.each(["in the write of its group", "on its own"])("an extraction that still runs when its asset is found gone %s keeps its job", async (how) => {
  const w = await sqlite();
  for (const id of ["a1", "a2"]) await w.add(id);
  beforeWrite(w, async () => {
    await w.jobs.save({ ...(await w.jobs.find("a2"))!, status: "running" });
    await w.writes.deleteAsset({ asset: (await w.metadata.find("a2"))!, usageScopes: ["project:p1", "workspace:ws1"] });
    if (how === "on its own") throw new Error("refused");
  });
  expect(await w.expire()).toMatchObject({ deletedAssets: ["a1"], failures: [] });
  // The scheduled run settles it, and queues the files that it left.
  expect(await w.jobIds()).toEqual(["a2"]);
});

test("a group whose jobs cannot be deleted is emptied all the same, and the run says so", async () => {
  const w = await sqlite();
  for (const id of ["a1", "a2"]) await w.add(id);
  const refused = new Error("refused");
  vi.spyOn(w.jobs, "deleteEnded").mockRejectedValueOnce(refused);
  expect((await w.expire()).failures).toEqual([refused]);
  expect(await w.keys()).toEqual([]);
  expect(await w.queued()).toEqual([]);
});

test.each(["list", "deleteMany"] as const)("a prefix whose %s the store refuses stays queued, and no file is left without one", async (call) => {
  const w = await sqlite();
  for (const id of ["a1", "a2", "a3"]) await w.add(id);
  const real = (w.storage[call] as (at: string | string[], options?: object) => Promise<unknown>).bind(w.storage);
  const refusing = vi.spyOn(w.storage as unknown as Record<string, typeof real>, call).mockImplementation(async (at, options) => {
    if ([at].flat().some((key) => key.startsWith("assets/a2/"))) throw new Error("refused");
    return real(at, options);
  });
  const { failures } = await w.expire();
  expect(failures).toHaveLength(1);
  expect(await w.ids()).toEqual([]);
  expect(await w.queued()).toContain("assets/a2/");
  for (const key of await w.keys()) expect(await w.queued()).toContain(key.replace(/[^/]*$/, ""));

  await w.drain();
  expect(await w.keys()).toEqual(["assets/a2/f.txt"]);
  expect(await w.queued()).toEqual(["assets/a2/"]);
  refusing.mockRestore();
  await w.drain();
  expect(await w.keys()).toEqual([]);
  expect(await w.queued()).toEqual([]);
});

test("assets with more files than one delete takes are emptied with the small ones of their group", async () => {
  const w = await sqlite();
  for (const id of ["a1", "a2", "a3", "a4"]) await w.add(id);
  for (const [id, files] of [["a1", 2500], ["a2", 700], ["a3", 600]] as const) {
    for (let i = 0; i < files; i++) await w.put(`assets/${id}/files/${i}`);
  }
  const deletes = vi.spyOn(w.storage, "deleteMany");
  expect(await w.expire()).toMatchObject({ budgetExhausted: false, failures: [] });
  for (const [keys] of deletes.mock.calls) expect(keys.length).toBeLessThanOrEqual(1000);
  expect(await w.keys()).toEqual([]);
  expect(await w.queued()).toEqual([]);
});

test("a store that deletes files one by one empties a group too", async () => {
  const w = await sqlite();
  for (const id of ["a1", "a2"]) await w.add(id);
  Object.assign(w.storage, { deleteMany: undefined });
  await w.expire();
  expect(await w.keys()).toEqual([]);
  expect(await w.queued()).toEqual([]);
});

// Every call is counted here, so that what the run reports is what it used.
test.each<[string, (w: World) => unknown]>([
  ["groups", () => {}],
  ["groups that are refused", (w) => vi.spyOn(w.writes, "deleteExpiredAssets").mockImplementation(async () => {
    await w.db.batch([]);
    throw new Error("refused");
  })],
  ["groups with files that the store refuses to delete", (w) => vi.mocked(w.storage.deleteMany).mockRejectedValue(new Error("refused"))],
  ["groups with more files than any run can delete", (w) => {
    const list = MemoryFileStorage.prototype.list.bind(w.storage);
    vi.mocked(w.storage.list).mockImplementation(async (at, options) => at === "assets/a4/" ? { keys: [`${at}x`], cursor: "more" } : list(at, options));
  }],
  ["groups in a store that deletes files one by one", (w) => Object.assign(w.storage, { deleteMany: undefined })],
])("a run of %s charges the calls it makes, never more than it may, and ends with nothing lost", async (_, arrange) => {
  for (let cap = 1; cap <= 90; cap++) {
    const w = await sqlite();
    for (let i = 0; i < 12; i++) await w.add(`a${i}`, i < 11 ? {} : { projectId: undefined, sessionId: "s" });
    for (let i = 0; i < 1001; i++) await w.put(`assets/a4/files/${i}`);
    const calls = [
      vi.spyOn(w.db, "execute"), vi.spyOn(w.db, "batch"), ...(["list", "delete", "deleteMany"] as const).map((name) => vi.spyOn(w.storage, name as "list")),
    ];
    arrange(w);
    const budget = new SubrequestBudget(cap + 50);
    budget.hold(50);
    const { budgetExhausted, failures } = await w.expire(budget);
    const made = calls.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    expect(budget.spent, `with ${cap}`).toBe(made);
    expect(made, `with ${cap}`).toBeLessThanOrEqual(cap);

    const [ids, queued] = [await w.ids(), await w.queued()];
    if (ids.length + queued.length > 0) expect(budgetExhausted || failures.length > 0, `with ${cap}`).toBe(true);
    for (const key of await w.keys()) {
      const id = key.split("/")[1];
      expect(ids.includes(id) || queued.includes(`assets/${id}/`), key).toBe(true);
    }
    calls.forEach((spy) => spy.mockRestore());
  }
});
