/** The events version 0 leaves (ADR-005, ADR-007): each in the write that makes the change, and only when there is one. */
import { beforeEach, describe, expect, test } from "vitest";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";
import type { SiteHost } from "../../core/site/repository";
import type { SqlClient } from "../../core/sql/port";
import { createSqliteClient } from "../memory/sqlite-node";
import { EventRecorder } from "./events";
import { SqlOriginalVersionStore } from "./original-versions";
import { recordingStores } from "./recording-stores";

const PRIVATE = "yamada-taro";
const asset = (over: Partial<AssetMetadata> = {}) => ({
  id: "a1", filename: `${PRIVATE}.zip`, contentType: `Application/ZIP ; name=${PRIVATE}`, size: 10, createdAt: 1, expiresAt: 0,
  status: "ready", projectId: "p1", userMeta: { owner: PRIVATE }, ...over,
} as AssetMetadata);
const later = (id: string) => ({
  id, assetId: "a1", version: 0, filename: "f.zip", contentType: "application/zip", size: 1, createdAt: 1,
} as AssetVersion);

let db: SqlClient;
let recorder: EventRecorder;
let stores: ReturnType<typeof recordingStores>;
let originals: SqlOriginalVersionStore;
let seen = 0;
beforeEach(async () => {
  seen = 0;
  db = createSqliteClient();
  await db.execute("INSERT INTO projects (id, name, created_at, updated_at, owner_id) VALUES ('p1', 'P', 1, 1, 'u1')");
  recorder = new EventRecorder(db, { webhooks: false });
  stores = recordingStores(db, recorder);
  originals = new SqlOriginalVersionStore(db, recorder);
});

/** The events since the last call, as [type, data]. */
async function events(): Promise<[unknown, unknown][]> {
  const { rows } = await db.execute("SELECT * FROM events WHERE seq > ?1 ORDER BY seq", [seen]);
  if (rows.length > 0) seen = Number(rows.at(-1)!.seq);
  expect(JSON.stringify(rows)).not.toContain(PRIVATE);
  return rows.map((row) => [row.type, JSON.parse(row.data as string)]);
}
const original = async (id = "a1") => (await stores.versions.findByAssetAndNumber(id, 0))!;
const ref = (versionId: string, assetId = "a1") => ({ assetId, versionId, version: 0 });

/** An asset with version 0 and version 1, and no event left to read. */
async function withBoth(): Promise<AssetVersion> {
  await stores.writes.createAsset({ asset: asset() });
  await stores.writes.createVersion({ version: later("v1") });
  await originals.assign(10, 0);
  await events();
  return original();
}

describe("version 0 being made", () => {
  test("by the upload: after the asset's own event, in its write", async () => {
    const writes = recordingStores(db, recorder, { assignOriginals: true }).recordAs({ type: "user", userId: PRIVATE }).writes;
    await writes.createAsset({ asset: asset() });
    const { id } = await original();
    expect(await events()).toEqual([
      ["asset.created", { assetId: "a1", size: 10, contentType: "application/zip", status: "ready" }],
      ["asset.version.created", { ...ref(id), size: 10, contentType: "application/zip", status: "ready" }],
    ]);
    const actors = (await db.execute("SELECT DISTINCT actor_type FROM events")).rows;
    expect(actors).toEqual([{ actor_type: "user" }]);
    await expect(writes.createAsset({ asset: asset() })).rejects.toThrow();
    expect(await events()).toEqual([]);
  });

  test("by the schedule: one event for each asset of a project, none for a demo asset or a second run", async () => {
    for (const id of ["a1", "a2"]) await stores.writes.createAsset({ asset: asset({ id, contentType: `text/${PRIVATE}` }) });
    await stores.writes.createAsset({ asset: asset({ id: "demo", projectId: undefined }) });
    await events();
    expect(await originals.assign(10, 0)).toBe(3);
    const made = await events();
    expect(made).toHaveLength(2);
    for (const id of ["a1", "a2"]) {
      expect(made).toContainEqual(["asset.version.created", { ...ref((await original(id)).id, id), size: 10, contentType: null, status: "ready" }]);
    }
    expect(await originals.assign(10, 0)).toBe(0);
    expect(await events()).toEqual([]);
  });

  test("an asset that got its version 0 between the read and the write keeps it, with no second event", async () => {
    await stores.writes.createAsset({ asset: asset() });
    const racing: SqlClient = {
      execute: (sql, args) => db.execute(sql, args),
      batch: async (all) => { await originals.assign(10, 0); return db.batch(all); },
    };
    expect(await new SqlOriginalVersionStore(racing, new EventRecorder(racing, { webhooks: false })).assign(10, 0)).toBe(0);
    expect((await events()).filter(([type]) => type === "asset.version.created")).toEqual([
      ["asset.version.created", expect.objectContaining({ versionId: (await original()).id })],
    ]);
  });
});

test("new metadata on version 0 is an update of that version, and the same metadata is none", async () => {
  const { id } = await withBoth();
  await stores.versions.update(id, { userMeta: { note: PRIVATE } });
  expect(await events()).toEqual([["asset.version.updated", { ...ref(id), fields: ["userMeta"] }]]);
  expect((await original()).userMeta).toEqual({ note: PRIVATE });
  await stores.versions.update(id, { userMeta: { note: PRIVATE } });
  expect(await events()).toEqual([]);
});

describe("version 0 going away", () => {
  test("deleted while active: both changes in one write, and nothing when it is repeated", async () => {
    const v0 = await withBoth();
    await stores.metadata.update("a1", { activeVersionId: v0.id });
    await events();
    expect(await stores.writes.deleteVersion({ version: v0 })).toBe(true);
    expect(await events()).toEqual([
      ["asset.version.deleted", ref(v0.id)],
      ["asset.active_version.changed", { assetId: "a1", from: v0.id, to: null }],
    ]);
    expect(await stores.writes.deleteVersion({ version: v0 })).toBe(false);
    await stores.versions.update(v0.id, { userMeta: { late: true } });
    expect(await events()).toEqual([]);
  });

  test.each(["deleted", "undone"])("%s while another version is active: only the deletion", async (how) => {
    const v0 = await withBoth();
    await stores.metadata.update("a1", { activeVersionId: "v1" });
    await events();
    await (how === "deleted" ? stores.writes.deleteVersion({ version: v0 }) : originals.undo(10));
    expect(await events()).toEqual([["asset.version.deleted", ref(v0.id)]]);
    expect((await stores.metadata.find("a1"))?.activeVersionId).toBe("v1");
  });

  test("a refused delete leaves no event", async () => {
    await stores.writes.createAsset({ asset: asset() });
    await originals.assign(10, 0);
    await events();
    await expect(stores.writes.deleteVersion({ version: await original() })).rejects.toThrow();
    expect(await events()).toEqual([]);
  });

  test("undone: the same events, and none for a version 0 that was deleted before", async () => {
    const v0 = await withBoth();
    await stores.metadata.update("a1", { activeVersionId: v0.id });
    await stores.writes.createAsset({ asset: asset({ id: "a2" }) });
    await stores.writes.createVersion({ version: { ...later("w1"), assetId: "a2" } });
    await originals.assign(10, 0);
    await stores.writes.deleteVersion({ version: await original("a2") });
    await events();
    expect(await originals.undo(10)).toBe(1);
    expect(await events()).toEqual([
      ["asset.version.deleted", ref(v0.id)],
      ["asset.active_version.changed", { assetId: "a1", from: v0.id, to: null }],
    ]);
    expect(await originals.undo(10)).toBe(0);
    expect(await events()).toEqual([]);
  });
});

test("previews turned on again on a host from before version 0 leave an event, since they now show it", async () => {
  await stores.writes.createAsset({ asset: asset() });
  const host = {
    hostname: `${PRIVATE}.sites.test`, assetId: "a1", projectId: "p1", kind: "subdomain", verifiedAt: null, disabledAt: null,
    previews: true, previewsOriginal: false, releasedAt: null, createdAt: 1, createdBy: "u1", verificationToken: null, certificateStatus: null,
  } as SiteHost;
  await stores.siteHosts.insert(host);
  await events();
  await stores.siteHosts.update(host.hostname, "a1", { previews: true });
  expect(await events()).toEqual([["site_host.previews_changed", { assetId: "a1", kind: "subdomain", previews: true }]]);
  await stores.siteHosts.update(host.hostname, "a1", { previews: true });
  expect(await events()).toEqual([]);
});
