import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";
import type { SealedSecret } from "../../core/webhook/secret";
import type { ErasureEntry } from "../../core/event/archive";
import { parseEventRetention } from "../../core/event/settings";
import { webhookUpkeep } from "../../core/webhook/housekeeping";
import { D1SqlClient } from "../cloudflare/sql";
import { buildEventLog } from "../events";
import { DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import { eventReads } from "./event-reads-fixture";
import { EventRecorder } from "./events";
import { recordingStores } from "./recording-stores";
import { SqlCompatStore } from "./compat";
import { SqlStorageUsageStore } from "./stores";
import { SqlWebhookStore } from "./webhooks";
import { initialHashState } from "../../core/compat/hash";
import type { BucketName, CredentialId, ObjectKey, UploadId } from "../../core/compat/model";
import { NO_QUOTAS } from "../../core/usage/quota";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

/** The statements of the event log and webhooks on the D1 of the Workers runtime, on a database that already held assets. */
let platform: PlatformProxy<{ DB: D1Database }>;
let directory: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "serve-events-d1-"));
  const configPath = join(directory, "wrangler.json");
  writeFileSync(configPath, JSON.stringify({
    name: "t", compatibility_date: "2025-03-10", d1_databases: [{ binding: "DB", database_name: "t", database_id: "t" }],
  }));
  platform = await getPlatformProxy({ configPath, persist: false });
}, 60_000);
afterAll(async () => {
  await platform.dispose();
  rmSync(directory, { recursive: true });
});

async function migrate(files: string[]) {
  for (const file of files) {
    const statements = readFileSync(join(DOMAIN_MIGRATIONS.dir, file), "utf8").replace(/^\s*--.*$/gm, "").split(/;\s*$/m);
    await platform.env.DB.batch(statements.filter((s) => s.trim() !== "").map((s) => platform.env.DB.prepare(s)));
  }
}

test("assets from before the event log get events, deliveries are owed with them, and one sender takes each", async () => {
  const files = readdirSync(DOMAIN_MIGRATIONS.dir).filter((name) => name.endsWith(".sql")).sort();
  await migrate(files.filter((name) => name < "0015"));
  const { DB } = platform.env;
  await DB.batch([
    DB.prepare("INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('w1', 'W', 1, 1)"),
    DB.prepare("INSERT INTO projects (id, name, workspace_id, owner_id, created_at, updated_at) VALUES ('p1', 'P', 'w1', 'u1', 1, 1)"),
    DB.prepare("INSERT INTO assets (id, filename, content_type, size, created_at, expires_at, project_id) VALUES ('old', 'f', 'text/plain', 1, 1, 2, 'p1')"),
  ]);
  await migrate(files.filter((name) => name >= "0015"));

  const db = new D1SqlClient(DB);
  let woken = 0;
  const recorder = new EventRecorder(db, { webhooks: true, wake: async () => { woken++; } });
  const stores = recordingStores(db, recorder);
  const webhooks = new SqlWebhookStore(db, recorder);
  const user = { type: "user", userId: "u1" } as const;
  await webhooks.create({ id: "wh_1", projectId: "p1", url: "https://hooks.example.com/", description: null, events: ["asset.*"], secret: "s" as SealedSecret }, user);

  await stores.recordAs(user).metadata.update("old", { description: "x" });
  await stores.recordAs(user).writes.createVersion({
    version: { id: "v1", assetId: "old", version: 0, filename: "f", contentType: "text/plain", size: 2, createdAt: 3 } as AssetVersion,
  });
  await stores.writes.createAsset({
    asset: { id: "demo", filename: "f", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 2, sessionId: "s1" } as AssetMetadata,
  });
  const { rows } = await db.execute("SELECT type, actor_type FROM events ORDER BY seq");
  expect(rows).toEqual([
    { type: "webhook.created", actor_type: "user" }, { type: "asset.updated", actor_type: "user" }, { type: "asset.version.created", actor_type: "user" },
  ]);
  expect((await db.execute("SELECT COUNT(*) AS n FROM event_actors")).rows).toEqual([{ n: 1 }]);
  expect(woken).toBe(2);

  const now = Date.now() + 1;
  const [first, second] = await Promise.all([webhooks.claim(now, 1), webhooks.claim(now, 1)]);
  expect(new Set([...first, ...second].map(({ eventType }) => eventType))).toEqual(new Set(["asset.updated", "asset.version.created"]));
  await webhooks.settle(first[0], "https://hooks.example.com/", { result: "succeeded", httpStatus: 204, durationMs: 5 }, now);
  await webhooks.settle(second[0], "https://hooks.example.com/", { result: "failed", error: "http_status", httpStatus: 410, durationMs: 5, retryAt: null, countsAgainstEndpoint: true, gone: true }, now);
  expect(await webhooks.find("p1", "wh_1")).toMatchObject({ enabled: false, disabledReason: "gone" });
  expect((await webhooks.listDeliveries("p1", "wh_1", { limit: 10 })).deliveries.map(({ state }) => state).sort()).toEqual(["dead", "succeeded"]);

  expect(await eventReads(db)).toEqual(["SEARCH", "SEARCH"]);

  const log = buildEventLog(db, parseEventRetention({}), null);
  expect(await log.store.lastSeq()).toBe(4);
  const actorId = (await db.execute("SELECT id FROM event_actors")).rows[0].id as string;
  const entries: ErasureEntry[] = [
    { id: "project", requestedAt: now, lastChangeAt: null, subject: { kind: "project", projectId: "p1" } },
    { id: "early", requestedAt: 1, lastChangeAt: null, subject: { kind: "project", projectId: "p1" } },
    { id: "person", requestedAt: now, lastChangeAt: null, subject: { kind: "person", actorIds: [actorId], siteHosts: [], credentialIds: [] } },
    { id: "stranger", requestedAt: now, lastChangeAt: null, subject: { kind: "person", actorIds: ["act_x"], siteHosts: [{ hostname: "h", createdAt: 1 }], credentialIds: ["c"] } },
  ];
  expect(await log.erasure.withWork(entries)).toEqual(new Set(["project", "person"]));
  expect(await webhookUpkeep(log.deliveries)).toEqual({ expired: 0, deleted: 0 });
}, 60_000);

test("a part without room under a quota is refused as such, and counts for nothing", async () => {
  const quotas = { ...NO_QUOTAS, project: 100 };
  const db = new D1SqlClient(platform.env.DB);
  const compat = new SqlCompatStore(db, quotas);
  const usage = new SqlStorageUsageStore(db, quotas);
  const id = "u1" as UploadId;
  await compat.createUpload({
    id, protocol: "s3", bucket: "media" as BucketName, key: "k" as ObjectKey, credentialId: "c" as CredentialId, expiresAt: 5000, revision: 0,
    phase: { state: "open", received: 0, total: null, hashState: initialHashState, parts: [] },
    meta: { contentType: "a/b", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
  }, 0, ["project:p9"]);
  const put = (partNumber: number, size: number) => compat.parts.put(
    id, { partNumber, size, stagedKey: `s/${partNumber}`, md5: new Uint8Array(16), checksum: null, restrictedSource: false, uploadedAt: 0 }, 0, { parts: 10, bytes: 1000 },
  );
  expect(await put(1, 60)).toMatchObject({ kind: "stored" });
  await expect(put(2, 41)).rejects.toMatchObject({ name: "QuotaExceeded", kind: "project" });
  await expect(usage.admit(["project:p9"], 41)).rejects.toMatchObject({ kind: "project" });
  await usage.admit(["project:p9"], 40);
}, 60_000);

test("the event rename is safe to repeat on D1", async () => {
  const { DB } = platform.env;
  await DB.batch([
    DB.prepare(`INSERT INTO events (id, type, schema_version, project_id, timestamp, actor_type, data)
                VALUES ('legacy', 'asset.access.changed', 1, 'p2', 1, 'system', '{}')`),
    DB.prepare(`INSERT INTO webhook_deliveries
                (id, endpoint_id, project_id, event_id, event_type, kind, state, next_attempt_at, created_at, updated_at)
                VALUES ('due', 'w2', 'p2', 'legacy', 'asset.access.changed', 'event', 'pending', 0, 1, 1)`),
  ]);
  for (let i = 0; i < 2; i++) {
    await migrate(["0024_event_names.sql"]);
    expect(await DB.prepare("SELECT type FROM events WHERE id = 'legacy'").first("type")).toBe("asset.access_changed");
    expect(await DB.prepare("SELECT event_type FROM webhook_deliveries WHERE id = 'due'").first("event_type")).toBe("asset.access_changed");
  }
  const adr = readFileSync(new URL("../../docs/adr/007-webhooks-and-event-log.md", import.meta.url), "utf8");
  const statements = adr.split("```sql\n")[1].split("```")[0].trim().split(/;\s*$/m).filter(Boolean);
  await DB.prepare(`UPDATE webhook_endpoints SET events = '["asset.*","asset.access.*","asset.access.changed"]' WHERE id = 'wh_1'`).run();
  await DB.batch(statements.map(sql => DB.prepare(sql)));
  expect(await DB.prepare("SELECT events FROM webhook_endpoints WHERE id = 'wh_1'").first("events"))
    .toBe('["asset.*","asset.access_changed"]');
});
