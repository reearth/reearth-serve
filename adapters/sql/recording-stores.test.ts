import { beforeEach, expect, test } from "vitest";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";
import { NotCurrent } from "../../core/asset/repository";
import type { SiteHost } from "../../core/site/repository";
import type { SqlClient } from "../../core/sql/port";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import { EventRecorder } from "./events";
import { recordingStores } from "./recording-stores";

let db: SqlClient;
let stores: ReturnType<typeof recordingStores>;
beforeEach(async () => {
  db = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS]);
  await db.execute("INSERT INTO projects (id, name, created_at, updated_at, owner_id) VALUES ('p1', 'P', 1, 1, 'u1')");
  stores = recordingStores(db, new EventRecorder(db, { webhooks: false }));
});

const PRIVATE = "yamada-taro";
const asset = (over: Partial<AssetMetadata> = {}): AssetMetadata => ({
  id: "a1", filename: `${PRIVATE}.zip`, contentType: `application/zip; name=${PRIVATE}`, size: 10, createdAt: 1, expiresAt: 2,
  status: "pending", projectId: "p1", url: "", ...over,
} as AssetMetadata);
const version = (over: Partial<AssetVersion> = {}): AssetVersion => ({
  id: "v1", assetId: "a1", version: 0, filename: `${PRIVATE}.zip`, contentType: "application/zip", size: 20, createdAt: 1,
  status: "pending", ...over,
} as AssetVersion);
const siteHost = (over: Partial<SiteHost> = {}): SiteHost => ({
  hostname: `${PRIVATE}.sites.test`, assetId: "a1", projectId: "p1", kind: "subdomain", verifiedAt: null, disabledAt: null,
  previews: false, releasedAt: null, createdAt: 1, createdBy: "u1", verificationToken: null, certificateStatus: null, ...over,
});

/** The events written since the last call, as [type, data without IDs of the asset]. */
let seen = 0;
beforeEach(() => { seen = 0; });
async function events(): Promise<[string, Record<string, unknown>][]> {
  const { rows } = await db.execute("SELECT * FROM events WHERE seq > ?1 ORDER BY seq", [seen]);
  if (rows.length > 0) seen = Number(rows.at(-1)!.seq);
  expect(JSON.stringify(rows)).not.toContain(PRIVATE);
  return rows.map((row) => {
    const { assetId, ...data } = JSON.parse(row.data as string) as Record<string, unknown>;
    expect(assetId).toBe("a1");
    expect(row.asset_id).toBe("a1");
    return [row.type as string, data];
  });
}

test("asset writes", async () => {
  await stores.writes.createAsset({ asset: asset(), usageScopes: ["project:p1"] });
  expect(await events()).toEqual([["asset.created", { size: 10, contentType: "application/zip", status: "pending" }]]);

  await stores.metadata.update("a1", { description: PRIVATE, userMeta: { owner: PRIVATE } });
  expect(await events()).toEqual([["asset.updated", { fields: ["description", "userMeta"] }]]);
  await stores.metadata.update("a1", { activeVersionId: "v9" });
  await stores.metadata.update("a1", { activeVersionId: "v9" });
  expect(await events()).toEqual([["asset.active_version_changed", { from: null, to: "v9" }]]);
  await stores.writes.createVersion({ version: version({ id: "v1" }) });
  expect(await events()).toMatchObject([["asset.version.created", {}]]);
  await stores.metadata.update("a1", { activeVersionId: "v1" });
  await events();
  await expect(stores.writes.createVersion({ version: version({ id: "v2" }), replaces: "a1" })).rejects.toThrow(NotCurrent);
  expect(await events()).toEqual([]);
  await stores.writes.createVersion({ version: version({ id: "v2" }), replaces: "v1" });
  expect(await events()).toMatchObject([["asset.version.created", {}], ["asset.active_version_changed", { from: "v1", to: null }]]);
  await stores.metadata.update("gone", { description: "x" });
  expect(await events()).toEqual([]);

  const job = { id: "a1", assetId: "a1", type: "archive-extraction", status: "running", createdAt: 1, updatedAt: 1 } as never;
  await stores.writes.saveJob({ job, asset: asset({ status: "ready" }) });
  await stores.writes.saveJob({ job, asset: asset({ status: "ready" }) });
  await stores.metadata.updateExtraction(asset({ status: "failed" }));
  expect(await events()).toEqual([
    ["asset.status_changed", { from: "pending", to: "ready" }], ["asset.status_changed", { from: "ready", to: "failed" }],
  ]);

  expect(await stores.writes.saveJob({ job, asset: asset({ status: "ready" }), seen: null })).toBe(false);
  expect(await events()).toEqual([]);

  // The asset's own job is version 0's: without that version its status stays.
  await db.execute("UPDATE assets SET original_deleted_at = 1");
  await stores.writes.saveJob({ job, asset: asset({ status: "ready" }) });
  expect(await events()).toEqual([]);

  await stores.writes.deleteAsset({ asset: asset() });
  await stores.writes.deleteAsset({ asset: asset() });
  expect(await events()).toEqual([["asset.deleted", {}]]);
});

test("access changes, with a new password counted as one", async () => {
  await stores.writes.createAsset({ asset: asset() });
  await events();
  await stores.metadata.setProtection("a1", { access: "password", hash: PRIVATE, salt: PRIVATE });
  await stores.metadata.setProtection("a1", { access: "password", hash: PRIVATE, salt: PRIVATE });
  await stores.metadata.setProtection("a1", { access: "restricted" });
  await stores.metadata.setProtection("a1", { access: "restricted" });
  expect(await stores.metadata.setAccessIfStill("a1", "public", "restricted")).toBe(false);
  expect(await stores.metadata.setAccessIfStill("a1", "restricted", "public")).toBe(true);
  expect(await events()).toEqual([
    ["asset.access_changed", { from: "public", to: "password" }],
    ["asset.access_changed", { from: "password", to: "password" }],
    ["asset.access_changed", { from: "password", to: "restricted" }],
    ["asset.access_changed", { from: "restricted", to: "public" }],
  ]);
});

test("version writes carry the number the database assigned", async () => {
  await stores.writes.createAsset({ asset: asset() });
  await events();
  const saved = await stores.writes.createVersion({ version: version() });
  await stores.writes.createVersion({ version: version({ id: "v2" }) });
  expect(await events()).toEqual([
    ["asset.version.created", { versionId: "v1", version: saved.version, size: 20, contentType: "application/zip", status: "pending" }],
    ["asset.version.created", { versionId: "v2", version: saved.version + 1, size: 20, contentType: "application/zip", status: "pending" }],
  ]);
  await stores.versions.update("v1", { userMeta: { owner: PRIVATE } });
  await stores.versions.update("v1", { status: "ready" });
  expect(await stores.writes.deleteVersion({ version: version({ version: 1 }) })).toBe(true);
  expect(await stores.writes.deleteVersion({ version: version({ version: 1 }) })).toBe(false);
  await stores.versions.delete("v2");
  const ref = { versionId: "v1", version: saved.version };
  expect(await events()).toEqual([
    ["asset.version.updated", { ...ref, fields: ["userMeta"] }],
    ["asset.version.status_changed", { ...ref, from: "pending", to: "ready" }],
    ["asset.version.deleted", ref],
    ["asset.version.deleted", { versionId: "v2", version: saved.version + 1 }],
  ]);
});

test("site hosts, and their release with the asset", async () => {
  await stores.writes.createAsset({ asset: asset() });
  await events();
  const name = siteHost().hostname;
  expect(await stores.siteHosts.insert(siteHost())).toBe("claimed");
  expect(await stores.siteHosts.insert(siteHost())).toBe("name_taken");
  expect(await stores.siteHosts.insert(siteHost({ hostname: "x.test", assetId: "gone" }))).toBe("asset_not_found");
  await stores.siteHosts.update(name, "a1", { disabledAt: 5 });
  await stores.siteHosts.update(name, "a1", { disabledAt: 6 });
  await stores.siteHosts.update(name, "a1", { disabledAt: null, previews: true });
  await stores.siteHosts.update(name, "a1", { verifiedAt: 7 });
  const kind = "subdomain";
  expect(await events()).toEqual([
    ["site_host.claimed", { kind }], ["site_host.disabled", { kind }], ["site_host.enabled", { kind }],
    ["site_host.previews_changed", { kind, previews: true }], ["site_host.verified", { kind }],
  ]);
  await stores.siteHosts.update(name, "a2", { disabledAt: 7 });
  await stores.siteHosts.release(name, "a2", 7);
  expect(await events()).toEqual([]);
  await stores.siteHosts.release(name, "a1", 8);
  await stores.siteHosts.release(name, "a1", 9);
  expect(await events()).toEqual([["site_host.released", { kind }]]);

  await stores.siteHosts.insert(siteHost({ hostname: "b.test" }));
  await stores.siteHosts.insert(siteHost({ hostname: "c.test", kind: "custom" }));
  await events();
  const { releasedSiteHosts } = await stores.writes.deleteAsset({ asset: asset() });
  expect(releasedSiteHosts).toHaveLength(2);
  const released = await events();
  expect(released.map(([type]) => type)).toEqual(["site_host.released", "site_host.released", "asset.deleted"]);
});

test("a name that goes to another project is released in the log of the one that held it, without saying who took it", async () => {
  await stores.writes.createAsset({ asset: asset() });
  const held = siteHost({ kind: "custom" });
  await stores.siteHosts.insert(held);
  await events();
  const { siteHosts } = stores.recordAs({ type: "user", userId: "u2" });
  await db.execute("INSERT INTO projects (id, name, created_at, updated_at, owner_id) VALUES ('p2', 'Q', 1, 1, 'u2')");
  await stores.writes.createAsset({ asset: asset({ id: "a2", projectId: "p2" }) });
  const next = { ...held, assetId: "a2", projectId: "p2", createdBy: "u2" };
  await siteHosts.insert(next, { ...held, verifiedAt: 7 });
  expect((await db.execute("SELECT * FROM event_actors WHERE user_id = 'u2'")).rows).toEqual([]);
  await siteHosts.insert(next, held);
  const { rows } = await db.execute(
    `SELECT type, project_id, asset_id, actor_type, actor_id, data FROM events WHERE seq > ?1 AND type LIKE 'site_host.%' ORDER BY seq`, [seen]);
  expect(rows.map((row) => ({ ...row, data: JSON.parse(String(row.data)) }))).toEqual([
    { type: "site_host.released", project_id: "p1", asset_id: "a1", actor_type: "system", actor_id: null,
      data: { assetId: "a1", kind: "custom" } },
    { type: "site_host.claimed", project_id: "p2", asset_id: "a2", actor_type: "user", actor_id: expect.any(String),
      data: { assetId: "a2", kind: "custom" } },
  ]);
  expect((await db.execute("SELECT project_id FROM event_actors WHERE user_id = 'u2'")).rows).toEqual([{ project_id: "p2" }]);
});

test("a demo asset leaves no event", async () => {
  await stores.writes.createAsset({ asset: asset({ projectId: undefined, sessionId: "s1" }) });
  await stores.metadata.update("a1", { description: "x" });
  await stores.writes.createVersion({ version: version() });
  await stores.writes.deleteAsset({ asset: asset() });
  expect((await db.execute("SELECT * FROM events")).rows).toEqual([]);
});

test("recordAs names the caller; the stores themselves name the system", async () => {
  await stores.recordAs({ type: "user", userId: "u1" }).writes.createAsset({ asset: asset() });
  await stores.recordAs({ type: "service", id: "cred1" }).metadata.update("a1", { spa: true });
  await stores.metadata.updateExtraction(asset({ status: "ready" }));
  const { rows } = await db.execute("SELECT actor_type, actor_id, (SELECT user_id FROM event_actors WHERE id = actor_id) AS user FROM events ORDER BY seq");
  expect(rows).toEqual([
    { actor_type: "user", actor_id: expect.stringMatching(/^act_[0-9a-f]{32}$/), user: "u1" },
    { actor_type: "service", actor_id: "cred1", user: null },
    { actor_type: "system", actor_id: null, user: null },
  ]);
});
