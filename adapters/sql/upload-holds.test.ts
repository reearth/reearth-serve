import { beforeEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient, type NodeSqlClient } from "../memory/sqlite-node";
import { SqlCompatStore } from "./compat";
import { SqlProjectStore, SqlStorageUsageStore } from "./stores";
import { SqlAtomicWrites } from "./writes";
import { initialHashState } from "../../core/compat/hash";
import type { BucketName, CredentialId, ObjectKey, UploadId, UploadPhase, UploadSession } from "../../core/compat/model";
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
  return { compat: new SqlCompatStore(sql, all), usage: new SqlStorageUsageStore(sql, all), writes: new SqlAtomicWrites(sql, undefined, { quotas: all }) };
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

  test("a commit goes on when the quota was lowered under it", async () => {
    await stores({ project: 100 }).compat.createUpload(upload("u1"), 0, SCOPES);
    const { compat } = stores({ project: 100 });
    await compat.updateUpload("u1" as UploadId, 0, open(80));
    expect(await stores({ project: 10 }).compat.updateUpload("u1" as UploadId, 1, sealed(80))).toBe(true);
    expect(await stores({ workspace: 10 }).compat.updateUpload("u1" as UploadId, 2, sealed(80))).toBe(true);
  });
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

test("without a quota no statement is added", async () => {
  const sent: string[] = [];
  const [execute, batch] = [sql.execute.bind(sql), sql.batch.bind(sql)];
  vi.spyOn(sql, "execute").mockImplementation((statement, args) => { sent.push(statement); return execute(statement, args); });
  vi.spyOn(sql, "batch").mockImplementation((statements) => { sent.push(...statements.map((s) => s.sql)); return batch(statements); });
  const counted = async (run: () => Promise<unknown>) => { sent.length = 0; await run(); return sent.length; };

  const { compat, usage, writes } = stores({});
  expect(await counted(() => usage.admit(SCOPES, 1))).toBe(0);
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
