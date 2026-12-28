import { expectProblem } from "../errors.testing";
/**
 * The original upload as version 0 (ADR-005): what the change does to rows an
 * older release wrote, what that release makes of the result, and the way back.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { fixture } from "../../adapters/memory/fixture";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlOriginalVersionStore } from "../../adapters/sql/original-versions";
import { SqlRequestLimits } from "../../adapters/sql/request-limits";
import { SqlSiteHostStore } from "../../adapters/sql/site-hosts";
import {
  SqlCleanupPendingStore, SqlJobStore, SqlMetadataStore, SqlProjectStore, SqlStorageUsageStore, SqlVersionStore,
} from "../../adapters/sql/stores";
import { SqlUsageLedger } from "../../adapters/sql/usage";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { handleScheduled } from "../cleanup/handler";
import { SubrequestBudget } from "../cleanup/usecase";
import { KeyValueUploadSessionStore } from "../kv/stores";
import type { SqlClient, SqlValue } from "../sql/port";
import { thumbnailFilename } from "../thumbnail/sizes";
import type { Deps } from "../types";
import { extractionMessageForJob, handleQueue } from "../extraction/handler";
import type { AssetMetadata, AssetVersion } from "./model";
import { applyVersionVerificationResult, newVersionVerificationJob } from "./version-verification";
import { maintainOriginalVersions, parseOriginalVersions, type OriginalVersionsMode } from "./original-versions";

const SESSION = "0123456789abcdef";
const A = "aaaaaaaaaaaaaaaa";
const headers = { "X-Session-Id": SESSION };
const text = (s: string) => new TextEncoder().encode(s);

let sql: SqlClient;
let storage: MemoryFileStorage;
let originals: SqlOriginalVersionStore;
let deps: Deps;
let app: Awaited<ReturnType<typeof fixture>>["app"];

beforeEach(async () => {
  sql = createSqliteClient();
  storage = new MemoryFileStorage();
  originals = new SqlOriginalVersionStore(sql);
  ({ app, deps } = await fixture({
    metadata: new SqlMetadataStore(sql), versions: new SqlVersionStore(sql), writes: new SqlAtomicWrites(sql),
    jobs: new SqlJobStore(sql), projects: new SqlProjectStore(sql), storage, blobRefs: new SqlBlobRefStore(sql),
    requestLimits: new SqlRequestLimits(sql), storageUsage: new SqlStorageUsageStore(sql), usageLedger: new SqlUsageLedger(sql), pendingCleanup: new SqlCleanupPendingStore(sql),
    siteHosts: new SqlSiteHostStore(sql), cache: new MemoryKeyValue(), siteHostSuffix: ".site.test",
    anonymousUploadEnabled: true, internalApiSecret: "test-only", uploadSessions: new KeyValueUploadSessionStore(new MemoryKeyValue()),
  }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  await deps.sessions.save({ id: SESSION, createdAt: 1 } as never, 3600);
});

async function put(key: string, data: string): Promise<void> {
  await storage.put(key, new Blob([text(data)]).stream(), "text/plain", data.length);
}

async function seedAsset(over: Partial<AssetMetadata> = {}, body = "first"): Promise<AssetMetadata> {
  const asset: AssetMetadata = {
    id: A, filename: "f.txt", contentType: "text/plain", size: body.length, createdAt: 1000, expiresAt: 0, sessionId: SESSION, ...over,
  };
  await put(`assets/${asset.id}/${asset.filename}`, body);
  await new SqlAtomicWrites(sql).createAsset({ asset, usageScopes: ["anonymous"] });
  return asset;
}

async function seedVersion(id: string, over: Partial<AssetVersion> = {}, body = "later"): Promise<AssetVersion> {
  const version: AssetVersion = {
    id, assetId: A, version: 0, filename: "f.txt", contentType: "text/plain", size: body.length, createdAt: 2000, ...over,
  };
  await put(`assets/${version.assetId}/v/${id}/${version.filename}`, body);
  return deps.writes.createVersion({ version, usageScopes: ["anonymous"] });
}

const run = (mode: OriginalVersionsMode) => maintainOriginalVersions({ mode, store: originals }, new SubrequestBudget(100));
const rows = async (table = "assets") => (await sql.execute(`SELECT * FROM ${table} ORDER BY 1`)).rows;
const originalOf = async (assetId = A) => (await deps.versions.findByAssetAndNumber(assetId, 0))!;
const get = (path: string, h: Record<string, string> = headers) => app.request(path, { headers: h });
const send = (method: string, path: string, body?: unknown, h: Record<string, string> = headers) =>
  app.request(path, { method, headers: { ...h, "Content-Type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
const used = async () => deps.storageUsage.get("anonymous");
const keys = async () => (await storage.list(`assets/${A}/`)).keys.sort();

test("a single file cannot be extracted", async () => {
  await seedAsset();
  const problem = await expectProblem(await send("POST", `/api/v1/assets/${A}/extract`), 400, "asset_not_archive");
  expect(problem).toMatchObject({ detail: "The asset's first upload is not an archive." });
});

describe("the setting", () => {
  test.each([[undefined, "off"], ["", "off"], ["off", "off"], ["on", "on"], ["undo", "undo"]])("%s reads as %s", (value, mode) => {
    expect(parseOriginalVersions(value)).toBe(mode);
  });

  test("anything else is off, and says so", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(parseOriginalVersions("true")).toBe("off");
    expect(error).toHaveBeenCalledOnce();
  });
});

describe("existing assets", () => {
  test("off changes no row", async () => {
    await seedAsset();
    const before = await rows();
    expect(await run("off")).toBe(0);
    expect(await rows()).toEqual(before);
    expect(await deps.versions.count(A)).toBe(0);
  });

  test("an asset with no later version gets its original as version 0", async () => {
    await seedAsset({ userMeta: { k: "v" }, contentEncoding: "gzip", originalSize: 50 });
    await run("on");
    const v0 = await originalOf();
    expect(v0.id).toMatch(/^[0-9a-f]{16}$/);
    expect(v0).toMatchObject({ assetId: A, version: 0, filename: "f.txt", size: 5, createdAt: 1000, userMeta: { k: "v" }, contentEncoding: "gzip", originalSize: 50 });
    expect(await (await get(`/api/v1/assets/${A}`)).json()).toMatchObject({ asset: { versionCount: 1, currentVersion: { id: v0.id, version: 0 } } });
  });

  test("an overwritten asset keeps serving its latest version, and the original can be made active", async () => {
    await seedAsset();
    await seedVersion("bbbbbbbbbbbbbbb1");
    await run("on");
    const v0 = await originalOf();
    expect(await (await get(`/files/${A}/f.txt`)).text()).toBe("later");
    expect(await (await get(`/files/${v0.id}/f.txt`)).text()).toBe("first");

    expect((await send("PUT", `/api/v1/assets/${A}/active-version`, { versionId: v0.id })).status).toBe(200);
    expect(await (await get(`/files/${A}/f.txt`)).text()).toBe("first");
    const list = await (await get(`/api/v1/assets/${A}/versions`)).json() as { versions: AssetVersion[] };
    expect(list.versions.map((v) => [v.version, v.id])).toEqual([[1, "bbbbbbbbbbbbbbb1"], [0, v0.id]]);
  });

  test("a stopped run goes on from where it was, and a repeated one changes nothing", async () => {
    for (let i = 0; i < 7; i++) await seedAsset({ id: `${i}`.repeat(16), createdAt: i });
    expect(await originals.assign(3, 0)).toBe(3);
    const first = await rows();
    expect(await originals.assign(3, 0)).toBe(3);
    expect(await originals.assign(3, 0)).toBe(1);
    const done = await rows();
    expect(done.slice(0, 3)).toEqual(first.slice(0, 3));
    expect(new Set(done.map((r) => r.original_version_id)).size).toBe(7);
    expect(await originals.assign(3, 0)).toBe(0);
    expect(await rows()).toEqual(done);
  });

  const OLD = Date.UTC(2026, 9, 1);
  test("an asset whose prefix may hold a later version's files is skipped, also once that version is gone", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const [present, deleted, stored] = ["1", "2", "3"].map((c) => c.repeat(16));
    for (const id of [present, deleted, stored]) await seedAsset({ id });
    await seedVersion("bbbbbbbbbbbbbbb1", { assetId: present, type: "archive", status: "failed", createdAt: OLD });
    await deps.jobs.save({ id: "j", assetId: deleted, versionId: "gone", type: "archive-extraction", status: "completed", createdAt: OLD, updatedAt: OLD });
    await seedVersion("bbbbbbbbbbbbbbb3", { assetId: stored, type: "archive", createdAt: OLD });
    await run("on");
    expect([await originalOf(present), await originalOf(deleted)]).toEqual([null, null]);
    expect(await originalOf(stored)).not.toBeNull();
    expect(warn.mock.calls.join()).toContain("2 assets skipped");
  });
});

describe("new uploads", () => {
  test("on gives the asset its version 0 in the same write; the first overwrite is still version 1", async () => {
    deps.writes = new SqlAtomicWrites(sql, undefined, { assignOriginals: true });
    const asset: AssetMetadata = { id: A, filename: "f.txt", contentType: "text/plain", size: 5, createdAt: 1, expiresAt: 0, userMeta: { a: 1 } };
    await deps.writes.createAsset({ asset, usageScopes: ["anonymous"] });
    expect(await originalOf()).toMatchObject({ version: 0, userMeta: { a: 1 } });
    expect(await used()).toMatchObject({ totalSize: 5, assetCount: 1 });
    expect((await seedVersion("bbbbbbbbbbbbbbb1")).version).toBe(1);
  });

  test("saving an asset again keeps its version 0", async () => {
    const asset = await seedAsset();
    await run("on");
    const [before] = await rows();
    await deps.metadata.save(asset, 0);
    expect((await rows())[0]).toEqual(before);
  });
});

describe("the way back", () => {
  test("undo restores every row to exactly what it was, and can be done again", async () => {
    await seedAsset({ userMeta: { k: "v" }, sha256: "ab".repeat(32), integrity: "verified" });
    await seedAsset({ id: "c".repeat(16), createdAt: 5, type: "archive", status: "ready", archiveFormat: "zip" });
    await seedVersion("bbbbbbbbbbbbbbb1");
    const before = [await rows(), await rows("asset_versions"), await rows("storage_usage"), await keys()];
    await run("on");
    const v0 = await originalOf();
    await deps.versions.update(v0.id, { userMeta: { mine: true } });
    await deps.metadata.update(A, { activeVersionId: v0.id });
    expect(await rows()).not.toEqual(before[0]);

    await run("undo");
    expect([await rows(), await rows("asset_versions"), await rows("storage_usage"), await keys()]).toEqual(before);
    await run("undo");
    expect(await rows()).toEqual(before[0]);
    expect((await get(`/files/${v0.id}/f.txt`)).status).toBe(404);
  });

  test("an active version other than the original stays active", async () => {
    await seedAsset();
    await seedVersion("bbbbbbbbbbbbbbb1");
    await seedVersion("bbbbbbbbbbbbbbb2");
    await deps.metadata.update(A, { activeVersionId: "bbbbbbbbbbbbbbb1" });
    await run("on");
    await run("undo");
    expect((await deps.metadata.find(A))?.activeVersionId).toBe("bbbbbbbbbbbbbbb1");
  });

  test("a deleted original stays deleted", async () => {
    await seedAsset();
    await seedVersion("bbbbbbbbbbbbbbb1");
    await run("on");
    await send("DELETE", `/api/v1/assets/${A}/versions/${(await originalOf()).id}`);
    const before = await rows();
    await run("undo");
    expect(await rows()).toEqual(before);
    await run("on");
    expect(await originalOf()).toBeNull();
  });
});

describe("the cron", () => {
  test("does what the setting says, and leaves a first upload that expires with its version 0 gone", async () => {
    await seedAsset();
    deps.originalVersions = { mode: "on", store: originals };
    await handleScheduled(deps);
    const { id } = await originalOf();
    await sql.execute("UPDATE assets SET expires_at = 1");
    await handleScheduled(deps);
    expect([await deps.metadata.find(A), await deps.versions.find(id), await keys()]).toEqual([null, null, []]);
    expect(await used()).toMatchObject({ totalSize: 0, assetCount: 0 });
  });

  test("a failing step does not stop the rest of the run", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const now = Date.now();
    await deps.jobs.save({ id: "j", assetId: A, type: "archive-extraction", status: "pending", createdAt: 1, updatedAt: 1 });
    deps.extractionQueue = { send: async () => {} } as never;
    deps.originalVersions = { mode: "on", store: { assign: () => Promise.reject(new Error("D1 timeout")) } as never };
    await expect(handleScheduled(deps)).rejects.toThrow("D1 timeout");
    expect(error).toHaveBeenCalled();
    expect(await deps.jobs.find("j")).toMatchObject({ status: "failed" });
    expect((await deps.jobs.find("j"))!.updatedAt).toBeGreaterThanOrEqual(now);
  });

  test("off gives out no ID, and honours one that is there", async () => {
    await seedAsset();
    await handleScheduled(deps);
    expect(await originalOf()).toBeNull();
    await run("on");
    await handleScheduled(deps);
    expect(await (await get(`/files/${(await originalOf()).id}/f.txt`)).text()).toBe("first");
  });
});

/** The statements the release before migration 0017 runs, as it wrote them. */
describe("an older release on the changed database", () => {
  const old = {
    asset: "SELECT * FROM assets WHERE id = ?1",
    version: "SELECT * FROM asset_versions WHERE id = ?1",
    latest: "SELECT * FROM asset_versions WHERE asset_id = ?1 ORDER BY version DESC LIMIT 1",
    addVersion: `INSERT INTO asset_versions (id, asset_id, version, filename, content_type, size, created_at)
      VALUES (?1, ?2, (SELECT COALESCE(MAX(version), 0) + 1 FROM asset_versions WHERE asset_id = ?2), 'f.txt', 'text/plain', 5, 3000)
      RETURNING version`,
    addAsset: `INSERT OR REPLACE INTO assets (id, filename, content_type, size, created_at, expires_at)
      VALUES (?1, 'f.txt', 'text/plain', 5, 3000, 0)`,
    addHost: `INSERT OR IGNORE INTO site_hosts (hostname, asset_id, project_id, kind, previews, created_at) VALUES (?1, ?2, 'p1', 'subdomain', 1, 1)`,
  };
  const first = async (statement: string, ...args: SqlValue[]) => (await sql.execute(statement, args)).rows[0];

  test("it finds the same asset, the same latest version and the next number", async () => {
    await seedAsset();
    await seedVersion("bbbbbbbbbbbbbbb1");
    const [asset, latest] = [await first(old.asset, A), await first(old.latest, A)];
    await run("on");
    const after = await first(old.asset, A);
    expect(after).toEqual({ ...asset, original_version_id: after.original_version_id });
    expect(await first(old.latest, A)).toEqual(latest);
    expect(await first(old.version, after.original_version_id as string)).toBeUndefined();
    expect(await first(old.addVersion, "bbbbbbbbbbbbbbb2", A)).toEqual({ version: 2 });
  });

  test("with the original active it serves the latest version, or the original when there is no other", async () => {
    await seedAsset();
    await run("on");
    await deps.metadata.update(A, { activeVersionId: (await originalOf()).id });
    const { active_version_id: active } = await first(old.asset, A);
    expect([await first(old.version, active as string), await first(old.latest, A)]).toEqual([undefined, undefined]);
    await first(old.addVersion, "bbbbbbbbbbbbbbb1", A);
    expect((await first(old.latest, A)).id).toBe("bbbbbbbbbbbbbbb1");
  });

  test("what it uploads meanwhile is given a version 0 by the next run", async () => {
    await first(old.addAsset, A);
    expect(await originalOf()).toBeNull();
    await run("on");
    expect(await originalOf()).toMatchObject({ version: 0 });
  });

  test("a row it rewrote after the original was deleted gets no version 0 without bytes", async () => {
    await seedAsset();
    await seedVersion("bbbbbbbbbbbbbbb1");
    await run("on");
    await send("DELETE", `/api/v1/assets/${A}/versions/${(await originalOf()).id}`);
    // INSERT OR REPLACE naming only the columns that release knows.
    const known = "id, filename, content_type, size, created_at, expires_at, session_id, sha256, integrity, blob_key";
    await sql.execute(`INSERT OR REPLACE INTO assets (${known}) SELECT ${known} FROM assets WHERE id = ?1`, [A]);
    await run("on");
    expect(await originalOf()).toBeNull();
    expect((await send("DELETE", `/api/v1/assets/${A}/versions/bbbbbbbbbbbbbbb1`)).status).toBe(409);
    expect(await (await get(`/files/${A}/f.txt`)).text()).toBe("later");
  });

  test("a site it turned previews on for does not show the original", async () => {
    await seedAsset();
    await first(old.addHost, "name.site.test", A);
    await run("on");
    expect(await deps.siteHosts.find("name.site.test")).toMatchObject({ previews: true, previewsOriginal: false });
  });
});

describe("access through the ID of version 0", () => {
  const paths = (v0: string) => [`/files/${v0}/f.txt`, `/files/${v0}/f.txt?thumb=sm`];

  test.each(["restricted", "password"] as const)("a %s asset refuses it like its own ID", async (access) => {
    await seedAsset();
    await seedVersion("bbbbbbbbbbbbbbb1");
    await run("on");
    const v0 = (await originalOf()).id;
    await sql.execute("UPDATE assets SET access = ?1 WHERE id = ?2", [access, A]);
    const [own, later] = [await get(`/files/${A}/f.txt`, {}), await get("/files/bbbbbbbbbbbbbbb1/f.txt", {})];
    expect(own.status).toBeGreaterThanOrEqual(400);
    for (const path of paths(v0)) {
      const res = await get(path, {});
      expect([res.status, res.headers.get("Cache-Control")]).toEqual([later.status, later.headers.get("Cache-Control")]);
      expect(await res.text()).not.toContain("first");
    }
  });

  test("another caller cannot read, change, activate, pin or delete it", async () => {
    await seedAsset();
    await seedVersion("bbbbbbbbbbbbbbb1");
    await seedAsset({ id: "c".repeat(16), sessionId: "fedcba9876543210" });
    await run("on");
    const v0 = (await originalOf()).id;
    const foreign = (await originalOf("c".repeat(16))).id;
    const other = { "X-Session-Id": "fedcba9876543210" };
    await deps.sessions.save({ id: "fedcba9876543210", createdAt: 1 } as never, 3600);
    const before = await rows();
    const statuses = await Promise.all([
      get(`/api/v1/assets/${A}`, other), get(`/api/v1/assets/${A}/versions`, other), get(`/api/v1/assets/${A}/versions/${v0}`, other),
      send("PATCH", `/api/v1/assets/${A}/versions/${v0}`, { userMeta: {} }, other),
      send("PUT", `/api/v1/assets/${A}/active-version`, { versionId: v0 }, other),
      send("DELETE", `/api/v1/assets/${A}/versions/${v0}`, undefined, other),
      // Their own asset, and somebody else's version 0.
      get(`/api/v1/assets/${"c".repeat(16)}/versions/${v0}`, other),
      send("PATCH", `/api/v1/assets/${"c".repeat(16)}/versions/${v0}`, { userMeta: {} }, other),
      send("PUT", `/api/v1/assets/${"c".repeat(16)}/active-version`, { versionId: v0 }, other),
      send("DELETE", `/api/v1/assets/${"c".repeat(16)}/versions/${v0}`, undefined, other),
      // The ID is a version's, not an asset's.
      get(`/api/v1/assets/${v0}`), send("DELETE", `/api/v1/assets/${v0}`),
    ].map(async (r) => (await r).status));
    expect(statuses).toEqual(Array(12).fill(404));
    expect(await rows()).toEqual(before);
    expect(foreign).not.toBe(v0);
  });

  test("the asset's own fields never carry it", async () => {
    await seedAsset();
    await run("on");
    const { asset } = await (await get(`/api/v1/assets/${A}`)).json() as { asset: Record<string, unknown> };
    const { currentVersion, ...own } = asset;
    expect(JSON.stringify(own)).not.toContain((currentVersion as AssetVersion).id);
    expect(Object.keys(own).filter((k) => /original(V|U|D)|versionMark|blobKey/.test(k))).toEqual([]);
    expect(currentVersion).not.toHaveProperty("blobKey");
  });
});

describe("deleting the original", () => {
  const V1 = "bbbbbbbbbbbbbbb1";
  const remove = async (id: string) => (await send("DELETE", `/api/v1/assets/${A}/versions/${id}`)).status;

  test("removes its own objects and usage, and nothing of a later version", async () => {
    await seedAsset();
    // Counted in the same scope, so that subtracting twice shows.
    await seedAsset({ id: "c".repeat(16) }, "another asset");
    for (const key of ["files/a", "_archive/_manifest.jsonl", "_thumbs/256.webp"]) await put(`assets/${A}/${key}`, "x");
    await seedVersion(V1);
    await put(`assets/${A}/v/${V1}/files/a`, "x");
    await run("on");
    const { id } = await originalOf();
    await deps.metadata.update(A, { activeVersionId: id });

    expect(await remove(id)).toBe(204);
    expect(await keys()).toEqual([`assets/${A}/v/${V1}/f.txt`, `assets/${A}/v/${V1}/files/a`]);
    expect(await used()).toMatchObject({ totalSize: 18, assetCount: 2 });
    expect(await deps.pendingCleanup.list(10)).toEqual([]);
    expect(await deps.metadata.find(A)).toMatchObject({ activeVersionId: null, originalDeleted: true });
    expect(await (await get(`/files/${A}/f.txt`)).text()).toBe("later");
    expect((await get(`/files/${id}/f.txt`)).status).toBe(404);
    expect(await remove(id)).toBe(404);
    expect(await used()).toMatchObject({ totalSize: 18, assetCount: 2 });

    expect((await send("DELETE", `/api/v1/assets/${A}`)).status).toBe(204);
    expect(await used()).toMatchObject({ totalSize: 13, assetCount: 1 });
  });

  test("a file named v does not take the later versions with it, now or in the cleanup", async () => {
    await seedAsset({ filename: "v" });
    await seedVersion(V1);
    await run("on");
    const listing = vi.spyOn(storage, "list").mockRejectedValue(new Error("down"));
    await remove((await originalOf()).id);
    listing.mockRestore();
    expect((await deps.pendingCleanup.list(10)).map((p) => p.prefix).sort()).toEqual(["_archive", "_thumbs", "files"].map((d) => `assets/${A}/${d}/`));
    expect(await keys()).toEqual([`assets/${A}/v/${V1}/f.txt`]);
  });

  /** What the ledger removes once the URL that uploaded the asset has expired and the grace period has passed. */
  const sweepAfterGrace = async () => {
    vi.useFakeTimers({ now: Date.now() + 3 * 86_400_000, toFake: ["Date"] });
    try {
      await handleScheduled(deps);
    } finally {
      vi.useRealTimers();
    }
  };

  test("bytes sent to its upload URL after that are removed, and those of a later version stay", async () => {
    await seedAsset({ createdAt: Date.now() });
    await seedVersion(V1);
    await run("on");
    expect(await remove((await originalOf()).id)).toBe(204);
    await put(`assets/${A}/f.txt`, "late");
    // Not while the URL can still write them again.
    await handleScheduled(deps);
    expect(await keys()).toContain(`assets/${A}/f.txt`);
    await sweepAfterGrace();
    expect(await keys()).toEqual([`assets/${A}/v/${V1}/f.txt`]);
    expect(await (await get(`/files/${A}/f.txt`)).text()).toBe("later");
  });

  test("the object of a file named v goes even when its delete fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedAsset({ filename: "v" });
    await seedVersion(V1);
    await run("on");
    vi.spyOn(storage, "delete").mockRejectedValueOnce(new Error("down"));
    expect(await remove((await originalOf()).id)).toBe(204);
    expect(await keys()).toContain(`assets/${A}/v`);
    await sweepAfterGrace();
    expect(await keys()).toEqual([`assets/${A}/v/${V1}/f.txt`]);
  });

  test("a blob it shares is released once, however often the delete is repeated", async () => {
    const sha = createHash("sha256").update("first").digest("hex");
    const blob = { key: `blobs/w1/${sha}`, scope: "w1", sha256: sha };
    const original = { kind: "written" as const, ref: blob };
    const asset: AssetMetadata = {
      id: A, filename: "f.txt", contentType: "text/plain", size: 5, createdAt: 1, expiresAt: 0, sessionId: SESSION,
      sha256: sha, integrity: "verified", blobKey: blob.key,
    };
    await deps.blobRefs.reserve(blob, Date.now());
    await deps.writes.createAsset({ asset, original });
    const reservation = `assets/${"c".repeat(16)}/f.txt`;
    await deps.blobRefs.reserve({ key: reservation, rowId: "c".repeat(16) }, Date.now());
    await deps.writes.createAsset({ asset: { ...asset, id: "c".repeat(16) }, original: { kind: "shared", ref: blob, reservation } });
    await seedVersion(V1);
    await run("on");
    const v0 = await originalOf();
    const count = async () => (await sql.execute("SELECT ref_count FROM blob_refs WHERE key = ?1", [blob.key])).rows[0].ref_count;
    expect(await count()).toBe(2);

    expect(await deps.writes.deleteVersion({ version: v0 })).toBe(true);
    expect(await count()).toBe(1);
    expect(await deps.writes.deleteVersion({ version: v0 })).toBe(false);
    expect((await send("DELETE", `/api/v1/assets/${A}`)).status).toBe(204);
    expect(await count()).toBe(1);
  });

  test("an original that moved to a blob leaves nothing of the object it had before", async () => {
    const sha = createHash("sha256").update("first").digest("hex");
    const blob = { key: `blobs/w1/${sha}`, scope: "w1", sha256: sha };
    const classic = `assets/${A}/f.txt`;
    await put(classic, "first");
    await put(blob.key, "first");
    await deps.blobRefs.reserve(blob, 1);
    await deps.blobRefs.reserve({ key: `assets/${"c".repeat(16)}/f.txt`, rowId: "c".repeat(16) }, 1);
    await deps.blobRefs.reserve({ key: classic, rowId: A }, 1);
    const asset: AssetMetadata = {
      id: "c".repeat(16), filename: "f.txt", contentType: "text/plain", size: 5, createdAt: 1, expiresAt: 0, sessionId: SESSION,
      sha256: sha, integrity: "verified", blobKey: blob.key,
    };
    await deps.writes.createAsset({ asset, original: { kind: "written", ref: blob } });
    await deps.writes.createAsset({
      asset: { ...asset, id: A }, original: { kind: "adopted", reserved: true, ref: blob, retire: { key: classic, since: Date.now() } },
    });
    await seedVersion(V1);
    await run("on");
    expect(await remove((await originalOf()).id)).toBe(204);
    expect(await keys()).toEqual([`assets/${A}/v/${V1}/f.txt`]);
    expect((await sql.execute("SELECT ref_count FROM blob_refs WHERE key = ?1", [blob.key])).rows).toEqual([{ ref_count: 1 }]);
    expect(await storage.head(blob.key)).not.toBeNull();
  });

  async function expectLastUsable(id: string) {
    const res = await send("DELETE", `/api/v1/assets/${A}/versions/${id}`);
    const problem = await expectProblem(res, 409, "last_usable_version");
    expect(problem).toMatchObject({
      detail: "Another usable version must remain. To withdraw the files for good, delete the asset.",
    });
  }

  test("the last usable version is refused, whichever goes first", async () => {
    await seedAsset();
    await run("on");
    const v0 = await originalOf();
    const before = [await rows(), await used(), await keys()];
    await expectLastUsable(v0.id);
    expect([await rows(), await used(), await keys()]).toEqual(before);

    await seedVersion(V1);
    await seedVersion("bbbbbbbbbbbbbbb2");
    expect(await remove(v0.id)).toBe(204);
    expect(await remove(V1)).toBe(204);
    await expectLastUsable("bbbbbbbbbbbbbbb2");
    expect(await used()).toMatchObject({ totalSize: 5 });
    expect(await (await get(`/files/${A}/f.txt`)).text()).toBe("later");
  });

  test("a later version whose hash is still being checked does not count as the one that stays", async () => {
    await seedAsset();
    await seedVersion(V1, { sha256: "ab".repeat(32), integrity: "pending" });
    await run("on");
    const v0 = await originalOf();
    await expectLastUsable(v0.id);
    await sql.execute("UPDATE asset_versions SET integrity = 'verified'");
    expect(await remove(v0.id)).toBe(204);
  });

  test("deleting the original before the extraction write returns a conflict, then the reason on retry", async () => {
    await seedAsset({ filename: "f.zip", type: "archive", archiveFormat: "zip" });
    await seedVersion(V1);
    await run("on");
    const { id } = await originalOf();
    const save = deps.writes.saveJob.bind(deps.writes);
    vi.spyOn(deps.writes, "saveJob").mockImplementationOnce(async (input) => {
      expect(await remove(id)).toBe(204);
      return save(input);
    });

    const extract = () => send("POST", `/api/v1/assets/${A}/extract`);
    const conflict = await expectProblem(await extract(), 409, "concurrent_change");
    expect(conflict).toMatchObject({ detail: "The asset or its job changed meanwhile. Send the request again." });
    expect(await deps.jobs.find(A)).toBeNull();
    await expectProblem(await extract(), 409, "original_deleted");
  });

  test.each(["pending", "running"] as const)("the original stays while extraction is %s", async (status) => {
    const archive = { type: "archive", status: "failed", archiveFormat: "zip", jobId: A } as const;
    await seedAsset({ filename: "f.zip", ...archive });
    await seedVersion(V1);
    const job = { id: A, assetId: A, type: "archive-extraction" as const, status, createdAt: 1, updatedAt: 1 };
    await deps.jobs.save(job);
    await run("on");
    const { id } = await originalOf();
    const res = await send("DELETE", `/api/v1/assets/${A}/versions/${id}`);
    const problem = await expectProblem(res, 409, "extraction_in_progress");
    expect(problem).toMatchObject({ detail: expect.stringContaining("queued or running") });
    await deps.jobs.save({ ...job, status: "failed" });
    expect(await remove(id)).toBe(204);
    expect(await extractionMessageForJob(job, deps.metadata, deps.versions)).toBeNull();
    await expectProblem(await send("POST", `/api/v1/assets/${A}/extract`), 409, "original_deleted");
  });

  test("with no version 0, the last later version still goes and the original is served", async () => {
    await seedAsset();
    await seedVersion(V1);
    expect(await remove(V1)).toBe(204);
    expect(await (await get(`/files/${A}/f.txt`)).text()).toBe("first");
  });
});

describe("after the original was deleted", () => {
  const V1 = "bbbbbbbbbbbbbbb1";
  const zip = { filename: "f.zip", type: "archive", status: "failed", archiveFormat: "zip", jobId: A } as const;
  async function deleteOriginal(over: Partial<AssetMetadata> = {}) {
    const asset = await seedAsset(over);
    await seedVersion(V1);
    await run("on");
    expect((await send("DELETE", `/api/v1/assets/${A}/versions/${(await originalOf()).id}`)).status).toBe(204);
    return asset;
  }

  test("extract reports a deleted first upload even if it was already extracted", async () => {
    await deleteOriginal({ ...zip, status: "ready", fileCount: 1 });
    await expectProblem(await send("POST", `/api/v1/assets/${A}/extract`), 409, "original_deleted");
  });

  test("extract reports a deleted first upload even if it was a single file", async () => {
    await deleteOriginal();
    await expectProblem(await send("POST", `/api/v1/assets/${A}/extract`), 409, "original_deleted");
  });

  test("a copy of the row read before does not bring back its size or blob", async () => {
    const asset = await deleteOriginal();
    await deps.metadata.save({ ...asset, blobKey: "blobs/w1/x", sha256: "ab".repeat(32), integrity: "pending" }, 0);
    expect((await rows())[0]).toMatchObject({ size: 0, blob_key: null, sha256: null, integrity: "verified" });
    expect(await originalOf()).toBeNull();
  });

  const lateJob = { id: A, assetId: A, type: "archive-extraction", status: "failed", retryCount: 99, createdAt: 1, updatedAt: 1 } as const;
  const report = (body: object) => app.request(`/api/internal/jobs/${A}/status`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer test-only" }, body: JSON.stringify(body),
  });

  test.each([
    [{ status: "running", fileCount: 1 }, 409, "failed"],
    [{ status: "completed", fileCount: 7, extractedSize: 70 }, 200, "completed"],
    [{ status: "failed", error: "late", permanent: true }, 200, "failed"],
  ])("an extractor still running then changes nothing on the asset and leaves no file: %o", async (body, answer, status) => {
    await deleteOriginal({ ...zip, expiresAt: Date.now() + 1000 });
    await deps.jobs.save({ ...lateJob });
    for (const key of ["files/index.html", "files/_redirects", "_archive/_manifest.jsonl", "_thumbs/sm.webp"]) await put(`assets/${A}/${key}`, "/a /b 301");
    const before = await rows();
    expect((await report(body)).status).toBe(answer);
    expect(await rows()).toEqual(before);
    expect((await deps.jobs.find(A))?.status).toBe(status);
    await handleScheduled(deps);
    expect(await keys()).toEqual([`assets/${A}/v/${V1}/f.txt`]);
  });

  test("a report that read the asset before the delete changes nothing on it after", async () => {
    const asset = await deleteOriginal(zip);
    const before = await rows();
    await deps.writes.saveJob({ job: { ...lateJob, status: "completed" }, asset: { ...asset, status: "ready", fileCount: 7 } });
    await deps.metadata.updateExtraction({ ...asset, status: "ready", fileCount: 7 });
    expect(await rows()).toEqual(before);
    await sql.execute("UPDATE assets SET status = 'extracting'");
    expect(await deps.jobs.listStuckAssets!(10)).toEqual([]);
  });

  test("a message to extract it starts nothing", async () => {
    await deleteOriginal(zip);
    const launchArchiveExtractor = vi.fn(async () => {});
    deps.containers = { archiveExtractorAvailable: true, launchArchiveExtractor } as never;
    const message = { id: "m", body: { jobId: A, assetId: A, archiveKey: `assets/${A}/f.zip`, archiveFilename: "f.zip", archiveFormat: "zip" }, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await handleQueue([message as never], deps);
    expect(launchArchiveExtractor).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalled();
  });

  test("bytes that do not match a version's hash go, also when an older release deleted every other version", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await deleteOriginal();
    const wrong = await seedVersion("bbbbbbbbbbbbbbb2", { sha256: "0".repeat(64), integrity: "pending" });
    await sql.execute("DELETE FROM asset_versions WHERE id = ?1", [V1]);
    const job = newVersionVerificationJob((await deps.metadata.find(A))!, wrong, 1);
    await deps.jobs.save(job);
    expect(await applyVersionVerificationResult(deps, job, { status: "completed", sha256: "ab".repeat(32) })).toBe("rejected");
    expect((await get(`/files/${A}/f.txt`)).status).toBe(404);
  });
});

test("the original's own URL is cached for good only once the URL that uploaded it has expired", async () => {
  await seedAsset({ createdAt: Date.now() });
  await run("on");
  await put(`assets/${A}/_thumbs/${thumbnailFilename("sm")}`, "thumb");
  const file = `/files/${(await originalOf()).id}/f.txt`;
  const cached = () => Promise.all([[file, "first"], [`${file}?thumb=sm`, "thumb"]].map(async ([url, body]) => {
    const res = await get(url);
    expect([res.status, await res.text()]).toEqual([200, body]);
    return res.headers.get("Cache-Control");
  }));
  expect(await cached()).toEqual(Array(2).fill("public, max-age=0, must-revalidate"));
  await sql.execute("UPDATE assets SET created_at = created_at - 86400001");
  expect(await cached()).toEqual(Array(2).fill("public, max-age=31536000, immutable"));
});

test("a number an older release freed is not given out again", async () => {
  await seedAsset();
  await seedVersion("bbbbbbbbbbbbbbb1");
  await sql.execute("DELETE FROM asset_versions");
  expect((await seedVersion("bbbbbbbbbbbbbbb2")).version).toBe(2);
});

test("a deleted version's number is not given to the next upload", async () => {
  await seedAsset();
  await seedVersion("bbbbbbbbbbbbbbb1");
  await seedVersion("bbbbbbbbbbbbbbb2");
  await send("DELETE", `/api/v1/assets/${A}/versions/bbbbbbbbbbbbbbb2`);
  expect((await seedVersion("bbbbbbbbbbbbbbb3")).version).toBe(3);
});

describe("files of version 0", () => {
  test("an extracted archive serves its files, listing and original from the asset's own prefix", async () => {
    await seedAsset({ filename: "s.zip", type: "archive", status: "ready", archiveFormat: "zip", fileCount: 1 });
    await put(`assets/${A}/files/index.html`, "<p>first");
    await put(`assets/${A}/_archive/_manifest.jsonl`, '{"path":"index.html","size":8,"contentType":"text/html"}\n');
    const before = await Promise.all([`/files/${A}/index.html`, `/api/v1/assets/${A}/files`].map(async (p) => (await get(p)).text()));
    await run("on");
    const { id } = await originalOf();
    expect(await Promise.all([`/files/${A}/index.html`, `/api/v1/assets/${A}/files`].map(async (p) => (await get(p)).text()))).toEqual(before);
    const page = await get(`/files/${id}/index.html`);
    expect([page.status, await page.text()]).toEqual([200, "<p>first"]);
    const original = await get(`/files/${id}/s.zip?thumb=sm`);
    expect([original.status, await original.text()]).toEqual([200, "first"]);
  });

  test("a job of a deleted original cannot be retried", async () => {
    await seedAsset({ filename: "s.zip", type: "archive", status: "failed", archiveFormat: "zip" });
    await seedVersion("bbbbbbbbbbbbbbb1");
    await deps.jobs.save({ id: A, assetId: A, sessionId: SESSION, type: "archive-extraction", status: "failed", createdAt: 1, updatedAt: 1 });
    await run("on");
    expect((await send("POST", `/api/v1/jobs/${A}/retry`)).status).toBe(200);
    await deps.jobs.save({ id: A, assetId: A, sessionId: SESSION, type: "archive-extraction", status: "failed", createdAt: 1, updatedAt: 1 });
    await send("DELETE", `/api/v1/assets/${A}/versions/${(await originalOf()).id}`);
    const refused = await send("POST", `/api/v1/jobs/${A}/retry`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "nothing_to_run" });
    expect((await deps.jobs.find(A))?.status).toBe("failed");
  });

  test("the ID of version 0 is not a finished upload session", async () => {
    await seedAsset();
    await run("on");
    expect((await send("POST", `/api/v1/assets/uploads/${(await originalOf()).id}/complete`)).status).toBe(404);
  });
});
