import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { createApp } from "../../core/app";
import { createArchiveCache } from "../../core/archive";
import type { AssetMetadata } from "../../core/asset/model";
import { storageKey } from "../../core/asset/usecase/shared";
import { DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import { buildDeps } from "./cloudflare-deps";

// The real launcher imports `cloudflare:workers`, which only exists inside workerd.
vi.mock("./container", () => ({ CloudflareContainerLauncher: class {} }));
vi.setConfig({ testTimeout: 60_000 });

const BASE_URL = "https://api.example.test";
const KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 9).toString("base64") } });
const INTERNAL = "the-secret-of-the-internal-api-00";
const ERASURE = "the-secret-of-the-erasure-route-0";

let platform: PlatformProxy<Env>;
let directory: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "serve-event-settings-"));
  const configPath = join(directory, "wrangler.json");
  writeFileSync(configPath, JSON.stringify({
    name: "t", compatibility_date: "2025-03-10", d1_databases: [{ binding: "DB", database_name: "t", database_id: "t" }],
    r2_buckets: [{ binding: "STORAGE", bucket_name: "files" }], kv_namespaces: [{ binding: "KV", id: "t" }],
  }));
  platform = await getPlatformProxy<Env>({ configPath, persist: false });
  const { DB } = platform.env;
  for (const file of readdirSync(DOMAIN_MIGRATIONS.dir).filter((name) => name.endsWith(".sql")).sort()) {
    const statements = readFileSync(join(DOMAIN_MIGRATIONS.dir, file), "utf8").replace(/^\s*--.*$/gm, "").split(/;\s*$/m);
    await DB.batch(statements.filter((s) => s.trim() !== "").map((s) => DB.prepare(s)));
  }
  await DB.batch([
    DB.prepare("INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('w1', 'W', 1, 1)"),
    DB.prepare("INSERT INTO projects (id, name, workspace_id, owner_id, created_at, updated_at) VALUES ('p1', 'P', 'w1', 'u1', 1, 1)"),
    DB.prepare(`INSERT INTO webhook_endpoints (id, project_id, url, events, enabled, secret, created_at, updated_at)
      VALUES ('wh_1', 'p1', 'https://hooks.example.com/', '["*"]', 1, 's', 1, 1)`),
  ]);
}, 60_000);
afterAll(async () => {
  await platform.dispose();
  rmSync(directory, { recursive: true });
});
afterEach(() => vi.restoreAllMocks());

const depsWith = (settings: Partial<Env>) =>
  buildDeps({ ...platform.env, BASE_URL, ASSET_TTL_SECONDS: "3600", ...settings } as Env, createArchiveCache());

let assets = 0;

/** Records an upload with these settings, reads the file back over HTTP, and counts what the event left behind. */
async function storeAndRead(settings: Partial<Env>) {
  const deps = depsWith(settings);
  const id = `asset${++assets}`;
  await platform.env.STORAGE.put(storageKey(id, "f.txt"), "hello", { httpMetadata: { contentType: "text/plain" } });
  await deps.writes.createAsset({
    asset: { id, filename: "f.txt", contentType: "text/plain", size: 5, createdAt: 1, expiresAt: Date.now() + 3_600_000, projectId: "p1", status: "ready" } as AssetMetadata,
  });
  const res = await createApp(deps).request(`${BASE_URL}/files/${id}`);
  const count = async (sql: string) => (await platform.env.DB.prepare(sql).bind(id).first<{ n: number }>())?.n;
  return {
    file: [res.status, await res.text()], webhooks: deps.webhooks !== null,
    events: await count("SELECT COUNT(*) AS n FROM events WHERE asset_id = ?1"),
    deliveries: await count("SELECT COUNT(*) AS n FROM webhook_deliveries d JOIN events e ON e.id = d.event_id WHERE e.asset_id = ?1"),
  };
}

describe("webhook settings on Workers", () => {
  test("usable ones turn webhooks on", async () => {
    expect(await storeAndRead({ WEBHOOK_SECRET_KEYS: KEYS })).toEqual({ file: [200, "hello"], webhooks: true, events: 1, deliveries: 1 });
  });

  test.each<[string, Partial<Env>]>([
    ["keys that are not JSON", { WEBHOOK_SECRET_KEYS: "not json" }],
    ["a space for the keys", { WEBHOOK_SECRET_KEYS: " " }],
    ["an internal host that no URL can have", { WEBHOOK_SECRET_KEYS: KEYS, WEBHOOK_ALLOWED_INTERNAL_HOSTS: "receiver.internal" }],
  ])("with %s a file is still recorded and delivered, and no webhook delivery is owed", async (_name, settings) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await storeAndRead(settings)).toEqual({ file: [200, "hello"], webhooks: false, events: 1, deliveries: 0 });
    expect(log.mock.calls.flat().join("\n")).not.toMatch(/not json|receiver/);
  });
});

test("the erasure route on Workers takes EVENT_ERASURE_SECRET only", async () => {
  const erase = async (settings: Partial<Env>, token: string) => (await createApp(depsWith(settings)).request(`${BASE_URL}/api/internal/events/erasures`, {
    method: "POST", body: JSON.stringify({ projectId: "none" }), headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  })).status;
  expect(await erase({ INTERNAL_API_SECRET: INTERNAL }, INTERNAL)).toBe(503);
  expect(await erase({ INTERNAL_API_SECRET: INTERNAL, EVENT_ERASURE_SECRET: INTERNAL }, INTERNAL)).toBe(503);
  expect(await erase({ INTERNAL_API_SECRET: INTERNAL, EVENT_ERASURE_SECRET: ERASURE }, INTERNAL)).toBe(401);
  expect(await erase({ INTERNAL_API_SECRET: INTERNAL, EVENT_ERASURE_SECRET: ERASURE }, ERASURE)).toBe(200);
});
