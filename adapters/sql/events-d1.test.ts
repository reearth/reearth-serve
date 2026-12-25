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
import { SqlWebhookStore } from "./webhooks";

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
