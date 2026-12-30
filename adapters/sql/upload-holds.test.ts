import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient, DOMAIN_MIGRATIONS, type NodeSqlClient } from "../memory/sqlite-node";
import { SqlBlobRefStore } from "./blob-refs";
import { SqlCompatStore } from "./compat";
import { SqlProjectStore, SqlStorageUsageStore } from "./stores";
import { heldBytes } from "./upload-holds";
import { SqlAtomicWrites } from "./writes";
import { initialHashState } from "../../core/compat/hash";
import type { BucketName, CredentialId, ObjectKey, UploadId, UploadPhase, UploadSession } from "../../core/compat/model";
import type { CompatPublish } from "../../core/compat/repository";
import type { Sealed } from "../../core/compat/parts";
import { NO_QUOTAS, type StorageQuotas } from "../../core/usage/quota";

const media = "media" as BucketName;
const SCOPES = ["project:p1", "workspace:w1"];
const LIMITS = { parts: 10, bytes: 10_000 };

let sql: NodeSqlClient;
beforeEach(async () => {
  sql = createSqliteClient();
  for (const id of ["p1", "p2"]) await new SqlProjectStore(sql).save({ id, name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "w1" });
  await new SqlCompatStore(sql).insertBucket({ name: media, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
});

function stores(quotas: Partial<StorageQuotas>) {
  const all = { ...NO_QUOTAS, ...quotas };
  return { blobs: new SqlBlobRefStore(sql, all), compat: new SqlCompatStore(sql, all), usage: new SqlStorageUsageStore(sql, all), writes: new SqlAtomicWrites(sql, undefined, { quotas: all }) };
}

const open = (received = 0): UploadPhase => ({ state: "open", received, total: null, hashState: initialHashState, parts: [] });
const sealed = (size: number): UploadPhase =>
  ({ state: "committing", size, hashState: null, parts: [], owner: { token: "t", since: 0 }, owners: [], overwritingAssetId: null });
const upload = (id: string, protocol: "gcs" | "s3" = "gcs"): UploadSession => ({
  id: id as UploadId, protocol, bucket: media, key: id as ObjectKey, credentialId: "c1" as CredentialId, expiresAt: 5000, revision: 0, phase: open(),
  meta: { contentType: "a/b", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
});
const part = (id: string, partNumber: number, size: number) => ({
  partNumber, size, stagedKey: `compat-staging/${id}/${partNumber}`, md5: new Uint8Array(16), checksum: null, restrictedSource: false, uploadedAt: 0,
});
const asset = (id: string, size: number, projectId = "p1") =>
  ({ id, filename: "f", contentType: "a/b", size, createdAt: 1, expiresAt: 0, projectId });

/** What more fits into the scope, by the early check. */
async function room(usage: SqlStorageUsageStore, scope = "project:p1", limit = 100): Promise<number> {
  for (let size = limit; size > 0; size--) if (await usage.admit([scope], size).then(() => true, () => false)) return size;
  return 0;
}

describe("the bytes of unfinished uploads under a quota", () => {
  test("50 uploads that start at once and send the same size: only the one that fits is stored", async () => {
    const { compat, usage } = stores({ project: 100 });
    const ids = Array.from({ length: 50 }, (_, i) => `u${i}`);
    await Promise.all(ids.map((id) => compat.createUpload(upload(id, "s3"), 0, SCOPES)));
    const results = await Promise.allSettled(ids.map((id) => compat.parts.put(id as UploadId, part(id, 1, 60), 0, LIMITS)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ name: "QuotaExceeded", kind: "project" });
    expect((await sql.execute("SELECT COUNT(*) AS n FROM compat_upload_parts")).rows[0].n).toBe(1);
    expect(await room(usage)).toBe(40);
  });

  test("an upload counts in its project and its workspace, and another project's quota is its own", async () => {
    const { compat, usage } = stores({ project: 100, workspace: 150 });
    await compat.createUpload(upload("u1"), 0, SCOPES);
    expect(await compat.updateUpload("u1" as UploadId, 0, open(80))).toBe(true);
    expect([await room(usage), await room(usage, "workspace:w1", 150), await room(usage, "project:p2")]).toEqual([20, 70, 100]);
    await expect(usage.admit(["project:p2", "workspace:w1"], 71)).rejects.toMatchObject({ kind: "workspace" });
  });

  test("a write that lost its revision changes neither the upload nor what it holds", async () => {
    const { compat, usage } = stores({ project: 100 });
    await compat.createUpload(upload("u1"), 0, SCOPES);
    await compat.updateUpload("u1" as UploadId, 0, open(30));
    expect(await compat.updateUpload("u1" as UploadId, 0, open(70))).toBe(false);
    expect(await room(usage)).toBe(70);
  });

  test("a refused write leaves the upload as it was", async () => {
    const { compat, usage } = stores({ project: 100 });
    await compat.createUpload(upload("u1"), 0, SCOPES);
    await compat.updateUpload("u1" as UploadId, 0, open(30));
    await expect(compat.updateUpload("u1" as UploadId, 1, open(101))).rejects.toMatchObject({ name: "QuotaExceeded" });
    expect(await compat.findUpload("u1" as UploadId)).toMatchObject({ revision: 1, phase: { received: 30 } });
    expect(await room(usage)).toBe(70);
  });

  test("another failure is not reported as a quota", async () => {
    const { compat } = stores({ project: 100 });
    await compat.createUpload(upload("u1"), 0, SCOPES);
    await sql.execute("CREATE TRIGGER broken BEFORE UPDATE ON compat_uploads BEGIN SELECT RAISE(ABORT, 'disk fault'); END");
    await expect(compat.updateUpload("u1" as UploadId, 0, open(30))).rejects.toThrow("disk fault");
  });

  test("a part sent again counts once, and a smaller one gives room back", async () => {
    const { compat, usage } = stores({ project: 100 });
    await compat.createUpload(upload("u1", "s3"), 0, SCOPES);
    for (const size of [50, 50, 20]) await compat.parts.put("u1" as UploadId, part("u1", 1, size), 0, LIMITS);
    expect(await room(usage)).toBe(80);
  });

  test("a commit that leaves parts out holds their bytes until it is done, also when it is taken over", async () => {
    const { compat, usage } = stores({ project: 100 });
    await compat.createUpload(upload("u1", "s3"), 0, SCOPES);
    for (const [number, size] of [[1, 1], [2, 85]]) await compat.parts.put("u1" as UploadId, part("u1", number, size), 0, LIMITS);
    expect(await compat.parts.seal("u1" as UploadId, 0, sealed(1) as Sealed, ["compat-staging/u1/1"])).toBe(true);
    for (const revision of [1, 2]) {
      await compat.updateUpload("u1" as UploadId, revision, sealed(1));
      expect(await room(usage)).toBe(14);
    }
  });

  test.each((["s3", "gcs"] as const).flatMap((protocol) => ([
    ["room is free again", (usage: SqlStorageUsageStore) => usage.decrement("project:p1", 100, 0)],
    ["the upload has ended", () => sql.execute("DELETE FROM compat_uploads")],
    ["the upload has ended and its hold is gone", () => sql.execute("DELETE FROM upload_holds")],
    ["the database no longer answers", () => vi.spyOn(sql, "execute").mockRejectedValue(new Error("down"))],
  ] as const).map(([when, change]) => ({ protocol, when, change }))))("a refusal over $protocol stays one when $when before it is reported", async ({ protocol, change }) => {
    const { compat, usage } = stores({ project: 100 });
    await compat.createUpload(upload("u", protocol), 0, SCOPES);
    await usage.increment("project:p1", 100, 0);
    const batch = sql.batch.bind(sql);
    vi.spyOn(sql, "batch").mockImplementationOnce((statements) => batch(statements).catch(async (error: unknown) => {
      await change(usage);
      throw error;
    }));
    const write = protocol === "s3" ? compat.parts.put("u" as UploadId, part("u", 1, 90), 0, LIMITS) : compat.updateUpload("u" as UploadId, 0, open(90));
    await expect(write).rejects.toMatchObject({ name: "QuotaExceeded", kind: "project" });
  });

  test("a write that applied although its answer was lost is not reported as a refusal", async () => {
    const { compat, usage } = stores({ project: 100 });
    for (const id of ["u1", "u2"]) await compat.createUpload(upload(id, id === "u1" ? "s3" : "gcs"), 0, SCOPES);
    const batch = sql.batch.bind(sql);
    const lost = () => vi.spyOn(sql, "batch").mockImplementationOnce(async (statements) => {
      await batch(statements);
      await usage.increment("project:p1", 100, 0);
      throw new Error("connection lost");
    });
    lost();
    await expect(compat.parts.put("u1" as UploadId, part("u1", 1, 40), 0, LIMITS)).rejects.toThrow("connection lost");
    await usage.decrement("project:p1", 100, 0);
    lost();
    await expect(compat.updateUpload("u2" as UploadId, 0, open(40))).rejects.toThrow("connection lost");
  });

  test("the sum over the unfinished uploads does not read what they have stored",  () => {
    // `SqlClient` answers no rows for EXPLAIN.
    const planner = new DatabaseSync(":memory:");
    for (const file of readdirSync(DOMAIN_MIGRATIONS.dir).filter((name) => name.endsWith(".sql")).sort()) {
      planner.exec(readFileSync(join(DOMAIN_MIGRATIONS.dir, file), "utf8"));
    }
    // The plan's wording differs between SQLite versions, so this looks at the program: what it takes from a row of the table.
    const { rootpage } = planner.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'compat_uploads'").get()!;
    const columnsRead = (sum: string) => {
      const program = planner.prepare(`EXPLAIN SELECT ${sum}`).all();
      const cursors = program.filter(({ opcode, p2 }) => opcode === "OpenRead" && p2 === rootpage).map(({ p1 }) => p1);
      return program.filter(({ opcode, p1 }) => opcode === "Column" && cursors.includes(p1)).length;
    };
    const sum = heldBytes("'project:p1'");
    expect(columnsRead(sum)).toBe(0);
    expect(columnsRead(sum.replace("INDEXED BY idx_compat_uploads_unfinished", "NOT INDEXED"))).toBeGreaterThan(0);
  });

  test("a commit goes on when the quota was lowered under it", async () => {
    await stores({ project: 100 }).compat.createUpload(upload("u1"), 0, SCOPES);
    const { compat } = stores({ project: 100 });
    await compat.updateUpload("u1" as UploadId, 0, open(80));
    expect(await stores({ project: 10 }).compat.updateUpload("u1" as UploadId, 1, sealed(80))).toBe(true);
    expect(await stores({ workspace: 10 }).compat.updateUpload("u1" as UploadId, 2, sealed(80))).toBe(true);
  });
});

test("a commit that fails for another reason is not reported as a quota", async () => {
  const { compat, writes } = stores({ project: 100 });
  await compat.createUpload(upload("u1"), 0, SCOPES);
  await compat.updateUpload("u1" as UploadId, 0, open(60));
  await compat.claim(media, "u1" as ObjectKey, "object", 1000, 0);
  await sql.execute("CREATE TRIGGER broken BEFORE INSERT ON assets BEGIN SELECT RAISE(ABORT, 'disk fault'); END");
  const token = String((await sql.execute("SELECT claim_token FROM compat_bindings")).rows[0].claim_token);
  const hashes = { md5: new Uint8Array(16), crc32c: 1 };
  const publish: CompatPublish = {
    upload: { id: "u1" as UploadId, revision: 1 },
    hold: { kind: "claim", bucket: media, key: "u1" as ObjectKey, token, assetId: "a1" },
    record: { objectRef: "a1", hashes },
    result: {
      bucket: media, key: "u1" as ObjectKey, size: 60, contentType: "a/b", contentEncoding: null, metageneration: 1, etag: "a1",
      created: new Date(1), updated: new Date(1), hashes, userMeta: {},
    },
    reclaim: [],
  };
  await expect(writes.createAsset({ asset: asset("a1", 60), usageScopes: SCOPES, publish })).rejects.toThrow("disk fault");
});

describe("the end of an upload ends what it holds", () => {
  const ends: [string, (compat: SqlCompatStore) => Promise<unknown>][] = [
    ["aborted", (compat) => compat.deleteUpload("u1" as UploadId, 1)],
    ["aborted twice", async (compat) => { for (let i = 0; i < 2; i++) await compat.deleteUpload("u1" as UploadId, 1); }],
    ["failed", (compat) => compat.updateUpload("u1" as UploadId, 1, { state: "failed", error: { code: "bad_digest" } }, ["x/"])],
    ["swept after it expired", (compat) => compat.sweepUploads(6000, 0, 10)],
    ["aborted while the sweep removes it", (compat) => Promise.all([compat.deleteUpload("u1" as UploadId, 1), compat.sweepUploads(6000, 0, 10)])],
    ["removed with its bucket", (compat) => compat.deleteBucket("p1", media, 1)],
    ["removed with its project", () => new SqlProjectStore(sql).delete("p1")],
    ["lost, with its row gone", () => sql.execute("DELETE FROM compat_uploads")],
  ];
  test.each(ends)("%s", async (_, end) => {
    const { compat, usage } = stores({ workspace: 100 });
    await compat.createUpload(upload("u1"), 0, SCOPES);
    await compat.updateUpload("u1" as UploadId, 0, open(70));
    expect(await room(usage, "workspace:w1")).toBe(30);
    await end(compat);
    expect(await room(usage, "workspace:w1")).toBe(100);
  });

  test("the next upload of the scope removes the rows of ended ones, and no others", async () => {
    const { compat } = stores({ project: 100, workspace: 100 });
    for (const id of ["ended", "live"]) await compat.createUpload(upload(id), 0, SCOPES);
    await compat.deleteUpload("ended" as UploadId, 0);
    await compat.createUpload(upload("next"), 0, SCOPES);
    const { rows } = await sql.execute("SELECT upload, scope FROM upload_holds ORDER BY upload, scope");
    expect(rows.map((r) => `${r.upload} ${r.scope}`)).toEqual(["live", "next"].flatMap((id) => SCOPES.map((scope) => `${id} ${scope}`)));
  });
});

test("an upload that began before a quota was set holds nothing", async () => {
  await stores({}).compat.createUpload(upload("u1"), 0, SCOPES);
  const { compat, usage } = stores({ project: 100 });
  expect(await compat.updateUpload("u1" as UploadId, 0, open(500))).toBe(true);
  expect(await room(usage)).toBe(100);
});

test("an upload that is refused for its credential holds nothing", async () => {
  const { compat } = stores({ project: 100 });
  await sql.execute("CREATE TRIGGER full BEFORE INSERT ON compat_uploads BEGIN SELECT RAISE(IGNORE); END");
  expect(await compat.createUpload(upload("u1"), 0, SCOPES)).toBe(false);
  expect((await sql.execute("SELECT * FROM upload_holds")).rows).toEqual([]);
});

describe("the room that a presigned session holds", () => {
  const reservation = (bytes: number, exact = true) => ({ usageScopes: SCOPES, bytes, exact });
  const session = (id: string) => ({ key: `assets/${id}/f`, rowId: id });

  test("it is there until the asset is recorded, and ends once when completions race", async () => {
    const { blobs, usage, writes } = stores({ project: 100 });
    await blobs.reserve(session("a1"), 1000, reservation(60));
    expect(await room(usage)).toBe(40);
    const complete = () => writes.createAsset({ asset: asset("a1", 50), usageScopes: SCOPES, original: { kind: "classic", key: session("a1").key } });
    const results = await Promise.allSettled([complete(), complete(), complete()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await room(usage)).toBe(50);
  });

  test("of 50 that start at once only the one that fits is reserved", async () => {
    const { blobs, usage } = stores({ project: 100 });
    const results = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => blobs.reserve(session(`a${i}`), 1000, reservation(60))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ name: "QuotaExceeded", kind: "project" });
    expect((await sql.execute("SELECT COUNT(*) AS n FROM blob_refs")).rows[0].n).toBe(1);
    expect(await room(usage)).toBe(40);
  });

  test("a completion and the sweep that race end it once, whichever comes first", async () => {
    for (const first of ["sweep", "complete"]) {
      const { blobs, usage, writes } = stores({ project: 100 });
      const id = `a-${first}`;
      await blobs.reserve(session(id), 1000, reservation(30));
      const sweep = () => blobs.markDeleting([session(id).key], 2000, 3000);
      const complete = () => writes.createAsset({ asset: asset(id, 30), usageScopes: SCOPES, original: { kind: "classic", key: session(id).key } });
      const before = await room(usage);
      const [swept, completed] = first === "sweep"
        ? await Promise.allSettled([sweep(), complete()])
        : (await Promise.allSettled([complete(), sweep()])).reverse();
      expect(completed.status).toBe(first === "sweep" ? "rejected" : "fulfilled");
      expect(swept).toMatchObject({ value: first === "sweep" ? [session(id).key] : [] });
      expect(await room(usage)).toBe(before);
      if (first === "sweep") await blobs.finishDeleting([session(id).key], [], 3000);
      expect(await room(usage)).toBe(first === "sweep" ? before + 30 : before);
    }
  });

  test("a lost ledger row frees it, and the next session removes what it left", async () => {
    const { blobs, usage } = stores({ project: 100 });
    await blobs.reserve(session("a1"), 1000, reservation(100));
    expect(await room(usage)).toBe(0);
    await sql.execute("DELETE FROM blob_refs");
    expect(await room(usage)).toBe(100);
    await blobs.reserve(session("a2"), 1000, reservation(100));
    expect((await sql.execute("SELECT DISTINCT upload FROM upload_holds")).rows).toEqual([{ upload: "assets/a2/f" }]);
  });

  test("a size that is not exact takes what is left, but needs some", async () => {
    const { blobs, usage } = stores({ project: 100, workspace: 80 });
    await blobs.reserve(session("a1"), 1000, reservation(5000, false));
    expect([await room(usage), await room(usage, "workspace:w1", 80)]).toEqual([0, 0]);
    await expect(blobs.reserve(session("a2"), 1000, reservation(5000, false))).rejects.toMatchObject({ kind: "project" });
    expect((await sql.execute("SELECT COUNT(*) AS n FROM blob_refs")).rows[0].n).toBe(1);
  });

  test("a refusal names the scope that has no room", async () => {
    const { blobs } = stores({ project: 100, workspace: 50 });
    await expect(blobs.reserve(session("a1"), 1000, reservation(60))).rejects.toMatchObject({ kind: "workspace" });
  });

  test("a completion that fails for another reason is not refused for the room it holds itself", async () => {
    const { blobs, writes } = stores({ project: 100 });
    await blobs.reserve(session("a1"), 1000, reservation(60));
    vi.spyOn(sql, "batch").mockRejectedValueOnce(new Error("down"));
    const write = writes.createAsset({ asset: asset("a1", 60), usageScopes: SCOPES, original: { kind: "classic", key: session("a1").key } });
    await expect(write).rejects.toThrow("down");
  });

  test("a session from before the quota has none, and counts when it is completed", async () => {
    await stores({}).blobs.reserve(session("a1"), 1000, reservation(60));
    const { usage, writes } = stores({ project: 100 });
    expect(await room(usage)).toBe(100);
    await writes.createAsset({ asset: asset("a1", 60), usageScopes: SCOPES, original: { kind: "classic", key: session("a1").key } });
    expect(await room(usage)).toBe(40);
  });

  test("a deleted file does not count again when the sweep takes its key while no quota is set", async () => {
    const { blobs, usage, writes } = stores({ project: 100 });
    await blobs.reserve(session("a1"), 1000, reservation(30));
    await writes.createAsset({ asset: asset("a1", 30), usageScopes: SCOPES, original: { kind: "classic", key: session("a1").key } });
    await writes.deleteAsset({ asset: asset("a1", 30), usageScopes: SCOPES, cleanupPrefix: "assets/a1/" });
    const { zeroSince } = (await blobs.find(session("a1").key))!;
    expect(await stores({}).blobs.markDeleting([session("a1").key], zeroSince!, 3000)).toEqual([session("a1").key]);
    expect(await room(usage)).toBe(100);
  });

  test("the expired ones are those that hold room, are open, and whose links are over", async () => {
    const { blobs, writes } = stores({ project: 100 });
    for (const [id, expiresAt] of [["late", 2001], ["due", 2000], ["older", 1000], ["done", 900], ["given-up", 800]] as const) {
      await blobs.reserve(session(id), expiresAt, reservation(10));
    }
    await blobs.reserve(session("no-room"), 500);
    await writes.createAsset({ asset: asset("done", 10), usageScopes: SCOPES, original: { kind: "classic", key: session("done").key } });
    await blobs.giveUp([session("given-up").key], "given-up", 800);
    const due = await blobs.listExpiredUploads(2000, 10);
    expect(due.sort((a, b) => a.expiredAt - b.expiredAt)).toEqual([{ key: "assets/older/f", expiredAt: 1000 }, { key: "assets/due/f", expiredAt: 2000 }]);
    expect(await blobs.listExpiredUploads(2000, 1)).toHaveLength(1);
  });
});

test("without a quota no statement is added", async () => {
  const sent: string[] = [];
  const [execute, batch] = [sql.execute.bind(sql), sql.batch.bind(sql)];
  vi.spyOn(sql, "execute").mockImplementation((statement, args) => { sent.push(statement); return execute(statement, args); });
  vi.spyOn(sql, "batch").mockImplementation((statements) => { sent.push(...statements.map((s) => s.sql)); return batch(statements); });
  const counted = async (run: () => Promise<unknown>) => { sent.length = 0; await run(); return sent.length; };

  const { blobs, compat, usage, writes } = stores({});
  expect(await counted(() => blobs.reserve({ key: "assets/s1/f", rowId: "s1" }, 1000, { usageScopes: SCOPES, bytes: 1, exact: true }))).toBe(1);
  expect(await counted(() => usage.admit(SCOPES, 1))).toBe(0);
  expect(await counted(() => usage.admitSession(SCOPES, 1))).toBe(0);
  expect(await counted(() => blobs.listExpiredUploads(2000, 10))).toBe(0);
  expect(await counted(() => compat.createUpload(upload("u1"), 0, SCOPES))).toBe(1);
  expect(await counted(() => compat.updateUpload("u1" as UploadId, 0, open(1)))).toBe(1);
  expect(await counted(() => compat.createUpload(upload("u2", "s3"), 0, SCOPES))).toBe(1);
  expect(await counted(() => compat.parts.put("u2" as UploadId, part("u2", 1, 1), 0, LIMITS))).toBe(3);
  for (const run of [
    () => compat.deleteUpload("u1" as UploadId, 1),
    () => compat.sweepUploads(6000, 0, 10),
    () => writes.createAsset({ asset: asset("a1", 1), usageScopes: SCOPES }),
  ]) {
    await counted(run);
    expect(sent.filter((statement) => statement.includes("upload_holds"))).toEqual([]);
  }
});
