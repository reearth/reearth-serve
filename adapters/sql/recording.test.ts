import { beforeEach, expect, test } from "vitest";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";
import type { BucketName, ObjectKey } from "../../core/compat/model";
import type { CompatPublish } from "../../core/compat/repository";
import { createSqliteClient } from "../memory/sqlite-node";
import type { SqlClient } from "../../core/sql/port";
import { EventRecorder } from "./events";
import { recordingStores } from "./recording-stores";

let db: SqlClient;
let stores: ReturnType<typeof recordingStores>;
beforeEach(async () => {
  db = createSqliteClient();
  await db.execute("INSERT INTO projects (id, name, created_at, updated_at, owner_id) VALUES ('p1', 'P', 1, 1, 'u1')");
  stores = recordingStores(db, new EventRecorder(db, { webhooks: false }));
});

const asset = (over: Partial<AssetMetadata> = {}) => ({
  id: "a1", filename: "f.zip", contentType: "application/zip", size: 10, createdAt: 1, expiresAt: 0, projectId: "p1", ...over,
} as AssetMetadata);
const events = async () => (await db.execute("SELECT type, data FROM events ORDER BY seq")).rows;

test("no text that a caller typed reaches the log through the content type", async () => {
  await stores.writes.createAsset({ asset: asset({ contentType: "text/yamada.taro-1980-01-01" }) });
  expect(JSON.stringify(await events())).not.toContain("yamada");
});

test("an update that changes no value leaves no event", async () => {
  await stores.writes.createAsset({ asset: asset({ description: "same" }) });
  await stores.metadata.update("a1", { description: "same", spa: false });
  expect((await events()).map((row) => row.type)).toEqual(["asset.created"]);
});

test("a version publish that lost its hold leaves no second event", async () => {
  await stores.writes.createAsset({ asset: asset() });
  await db.batch([
    { sql: "INSERT INTO compat_buckets (name, project_id, created_at, last_generation) VALUES ('b', 'p1', 1, 1)" },
    { sql: "INSERT INTO compat_bindings (bucket, key, binding, asset_id, claimed_at, claim_token, lease_token, leased_at) VALUES ('b', 'k', 'object', 'a1', 1, 't', 'lease', 1)" },
    { sql: "INSERT INTO compat_uploads (id, bucket, key, credential_id, meta, expires_at, revision, phase) VALUES ('up', 'b', 'k', 'c', '{}', 9, 0, '{}')" },
  ]);
  const publish = {
    upload: { id: "up", revision: 0 }, hold: { kind: "lease", token: "lease", assetId: "a1", bucket: "b", key: "k" },
    record: { objectRef: "v1", hashes: { md5: new Uint8Array(16), crc32c: 1 } }, reclaim: [],
    result: { created: new Date(0), updated: new Date(0), hashes: null },
  } as unknown as CompatPublish;
  const version = { id: "v1", assetId: "a1", version: 0, filename: "f", contentType: "text/plain", size: 1, createdAt: 1 } as AssetVersion;
  await stores.writes.createVersion({ version, publish });
  await expect(stores.writes.createVersion({ version, publish })).rejects.toThrow();
  expect((await events()).filter((row) => row.type === "asset.version.created")).toHaveLength(1);
});

test("a create that is refused because its project or asset is gone leaves no event", async () => {
  await expect(stores.writes.createAsset({ asset: asset({ projectId: "gone" }) })).rejects.toThrow();
  const version = { id: "v1", assetId: "gone", version: 0, filename: "f", contentType: "text/plain", size: 1, createdAt: 1 } as AssetVersion;
  await expect(stores.writes.createVersion({ version })).rejects.toThrow();
  await stores.writes.createAsset({ asset: asset() });
  await expect(stores.writes.deleteAsset({ asset: asset(), ifExpiredAt: 5 })).rejects.toThrow();
  expect((await events()).map((row) => row.type)).toEqual(["asset.created"]);
});

test("a batch that fails on its last statement leaves neither change nor event", async () => {
  await stores.writes.createAsset({ asset: asset() });
  const failing: SqlClient = { execute: (sql, args) => db.execute(sql, args), batch: (all) => db.batch([...all, { sql: "INSERT INTO nowhere VALUES (1)" }]) };
  const broken = recordingStores(failing, new EventRecorder(failing, { webhooks: false }));
  await expect(broken.writes.deleteAsset({ asset: asset() })).rejects.toThrow();
  expect((await events()).map((row) => row.type)).toEqual(["asset.created"]);
  expect(await stores.metadata.find("a1")).not.toBeNull();
});

test("a metadata edit merges, deletes with null and replaces, records its notice with it, and leaves an event only when it changes something", async () => {
  await stores.writes.createAsset({ asset: asset({ userMeta: { a: "1", b: "2" } }) });
  const { writes } = stores.recordAs({ type: "service", id: "cred1" });
  const target = { assetId: "a1", versionId: null };
  const edited = async (mode: "merge" | "replace", values: Record<string, string>) => {
    const before = (await events()).length;
    const userMeta = await writes.editUserMeta({ target, edit: { mode, values }, notice: null, now: 5 });
    return [userMeta, (await events()).slice(before)];
  };
  const changed = [{ type: "asset.updated", data: JSON.stringify({ assetId: "a1", fields: ["userMeta"] }) }];
  expect(await edited("merge", { b: null as unknown as string, c: "3" })).toEqual([{ a: "1", c: "3" }, changed]);
  expect(await edited("merge", { c: "3" })).toEqual([{ a: "1", c: "3" }, []]);
  expect(await edited("replace", { d: "4" })).toEqual([{ d: "4" }, changed]);
  expect(await edited("replace", { d: "4" })).toEqual([{ d: "4" }, []]);
  expect((await db.execute("SELECT DISTINCT actor_type, actor_id FROM events WHERE type = 'asset.updated'")).rows).toEqual([{ actor_type: "service", actor_id: "cred1" }]);

  const notice = { objectRef: "a1", assetId: "a1", bucket: "b" as BucketName, key: "k" as ObjectKey };
  await writes.editUserMeta({ target, edit: { mode: "merge", values: {} }, notice, now: 5 });
  expect((await db.execute("SELECT object_ref, state FROM compat_notices")).rows).toEqual([{ object_ref: "a1", state: "pending" }]);
  expect(await writes.editUserMeta({ target: { assetId: "gone", versionId: null }, edit: { mode: "merge", values: { a: "1" } }, notice: null, now: 5 })).toBeNull();
});

test("a metadata edit of the original is one of its version 0 once it has one, and leaves the asset's own metadata alone", async () => {
  await recordingStores(db, new EventRecorder(db, { webhooks: false }), { assignOriginals: true }).writes.createAsset({ asset: asset({ userMeta: { a: "1" } }) });
  const original = async () => (await stores.versions.findByAssetAndNumber("a1", 0))!;
  const { id } = await original();
  await stores.versions.update(id, { userMeta: { a: "rest" } });
  const target = { assetId: "a1", versionId: null };
  const changes = async (mode: "merge" | "replace", values: Record<string, string>) => {
    const before = (await events()).length;
    const userMeta = await stores.writes.editUserMeta({ target, edit: { mode, values }, notice: null, now: 5 });
    expect((await original()).userMeta).toEqual(userMeta);
    return [userMeta, (await events()).slice(before)];
  };
  const changed = [{ type: "asset.version.updated", data: JSON.stringify({ assetId: "a1", versionId: id, version: 0, fields: ["userMeta"] }) }];
  expect(await changes("merge", { b: "2" })).toEqual([{ a: "rest", b: "2" }, changed]);
  expect(await changes("merge", { b: "2" })).toEqual([{ a: "rest", b: "2" }, []]);
  expect(await changes("replace", { c: "3" })).toEqual([{ c: "3" }, changed]);
  expect(await changes("replace", { c: "3" })).toEqual([{ c: "3" }, []]);
  expect((await stores.metadata.find("a1"))?.userMeta).toEqual({ a: "1" });
});

test("a metadata edit that comes after the delete of version 0 changes nothing", async () => {
  await recordingStores(db, new EventRecorder(db, { webhooks: false }), { assignOriginals: true }).writes.createAsset({ asset: asset({ userMeta: { a: "1" } }) });
  await stores.writes.createVersion({
    version: { id: "v1", assetId: "a1", version: 0, filename: "f", contentType: "text/plain", size: 1, createdAt: 1 } as AssetVersion,
  });
  const target = { assetId: "a1", versionId: null };
  expect(await stores.writes.editUserMeta({ target, edit: { mode: "merge", values: { b: "2" } }, notice: null, now: 5 })).toEqual({ a: "1", b: "2" });
  await stores.writes.deleteVersion({ version: (await stores.versions.findByAssetAndNumber("a1", 0))! });
  const row = async () => [(await db.execute("SELECT * FROM assets")).rows, await events(), (await db.execute("SELECT * FROM compat_notices")).rows];
  const notice = { objectRef: "a1", assetId: "a1", bucket: "b" as BucketName, key: "k" as ObjectKey };
  const before = await row();
  for (const mode of ["merge", "replace"] as const) {
    expect(await stores.writes.editUserMeta({ target, edit: { mode, values: { c: "3" } }, notice, now: 5 })).toBeNull();
  }
  for (const gone of [{ assetId: "gone", versionId: null }, { assetId: "a1", versionId: "gone" }]) {
    expect(await stores.writes.editUserMeta({ target: gone, edit: { mode: "merge", values: {} }, notice, now: 5 })).toBeNull();
  }
  expect(await row()).toEqual(before);
});

test("a metadata edit of a later version changes that version alone", async () => {
  await stores.writes.createAsset({ asset: asset({ userMeta: { a: "1" } }) });
  const version = { id: "v1", assetId: "a1", version: 0, filename: "f", contentType: "text/plain", size: 1, createdAt: 1 } as AssetVersion;
  await stores.writes.createVersion({ version });
  const before = (await events()).length;
  const edit = { mode: "merge" as const, values: { b: "2" } };
  expect(await stores.writes.editUserMeta({ target: { assetId: "a1", versionId: "v1" }, edit, notice: null, now: 5 })).toEqual({ b: "2" });
  expect((await stores.metadata.find("a1"))?.userMeta).toEqual({ a: "1" });
  expect((await events()).slice(before)).toMatchObject([{ type: "asset.version.updated" }]);
});
