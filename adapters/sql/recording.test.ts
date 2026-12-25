import { beforeEach, expect, test } from "vitest";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";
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
