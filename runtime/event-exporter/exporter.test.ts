import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { D1SqlClient } from "../../adapters/cloudflare/sql";
import { DAY, idsOf, insertActor, liveIds } from "../../adapters/memory/event-fixture";
import { MemoryEventArchive } from "../../adapters/memory/event-archive";
import { DOMAIN_MIGRATIONS } from "../../adapters/memory/sqlite-node";
import { SqlEventErasure } from "../../adapters/sql/event-erasure";
import { SqlEventRetention } from "../../adapters/sql/event-retention";
import type { StagingManifest } from "../../core/event/archive";
import { runExporter, STAGING_LIMITS, type ExporterDeps } from "../../core/event/export";
import { operatorSecret } from "../../core/event/operator-auth";
import { parseEventRetention } from "../../core/event/settings";
import { exporterApp } from "./app";
import { ContainerEventArchive, type WarehouseService } from "./archive";
import { exporterConfig } from "./env";
import { BucketErasureList, BucketExportStaging } from "./files";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const SECRET = "operator-".repeat(4);
const NOW = Date.parse("2026-03-01T00:00:00Z");
const CATALOG = { CATALOG_URI: "https://catalog.example.test/x", CATALOG_WAREHOUSE: "w", CATALOG_TOKEN: "t" };

describe("configuration", () => {
  test("the scheduled job refuses to run without the catalog, or with a period it cannot take", () => {
    expect(exporterConfig(CATALOG)).toMatchObject({ catalog: CATALOG, retention: { liveMs: 30 * DAY } });
    for (const name of Object.keys(CATALOG)) expect(() => exporterConfig({ ...CATALOG, [name]: "" })).toThrow(/required/);
    expect(() => exporterConfig({ ...CATALOG, CATALOG_URI: "http://catalog.example.test" })).toThrow(/https/);
    expect(() => exporterConfig({ ...CATALOG, EVENT_LIVE_DAYS: "7" })).toThrow(/EVENT_LIVE_DAYS/);
    expect(() => exporterConfig({ ...CATALOG, EVENT_ARCHIVE_DAYS: "0" })).toThrow(/EVENT_ARCHIVE_DAYS/);
  });

  test("a missing or short operator secret is none", () => {
    expect(operatorSecret(SECRET)).toBe(SECRET);
    for (const value of [undefined, "", "short"]) expect(operatorSecret(value)).toBeNull();
  });
});

describe("the container behind the archive port", () => {
  const manifest: StagingManifest = { day: "2026-01-01", token: "t", rows: 2, parts: [{ name: "part-0000.ndjson", rows: 2, sha256: "x" }] };
  const staging = { read: async () => "rows", write: async () => {}, remove: async () => {} };
  const service = (status: number, body = "{}") => {
    const calls: string[] = [];
    const answer: WarehouseService = {
      send: async (method, path, sent) => { calls.push(`${method} ${path} ${sent}`); return { status, body }; },
      read: async () => ({ status, body }),
    };
    return { calls, archive: new ContainerEventArchive(answer, staging) };
  };

  test("a day's files go first, then the task", async () => {
    const { archive, calls } = service(202);
    await archive.start("id", { kind: "export", manifest }, 5);
    expect(calls).toEqual(["PUT /tasks/id/parts/part-0000.ndjson rows", `POST /tasks/id ${JSON.stringify({ deadline: 5, task: { kind: "export", manifest } })}`]);
  });

  test("a refusal becomes a fixed word", async () => {
    await expect(service(409).archive.start("id", { kind: "cleanup" }, 5)).rejects.toMatchObject({ code: "archive_busy" });
    await expect(service(500, "secret detail").archive.start("id", { kind: "cleanup" }, 5)).rejects.toMatchObject({ code: "archive_refused" });
  });

  test("a container that is not running knows no task, and an answer that is not a status is an error", async () => {
    const asleep = new ContainerEventArchive({ send: async () => ({ status: 200, body: "" }), read: async () => null }, staging);
    expect(await asleep.status("id")).toEqual({ state: "unknown" });
    const good = { state: "succeeded", result: { kind: "export", rows: 2 } };
    expect(await service(200, JSON.stringify(good)).archive.status("id")).toEqual(good);
    for (const body of ["", "{}", '{"state":"done"}', '{"state":"succeeded"}', '{"state":"failed","error":"Token abc was refused"}', '{"state":"succeeded","result":{"kind":"export","rows":-1}}']) {
      await expect(service(200, body).archive.status("id"), body).rejects.toThrow();
    }
  });
});

describe("on local D1 and R2", () => {
  let directory: string;
  let platform: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database; STAGING: R2Bucket }>>>;
  let db: D1SqlClient;
  let deps: ExporterDeps & { archive: MemoryEventArchive };
  let now: number;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "event-exporter-"));
    const configPath = join(directory, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "t", compatibility_date: "2025-03-10",
      d1_databases: [{ binding: "DB", database_name: "t", database_id: "t" }], r2_buckets: [{ binding: "STAGING", bucket_name: "staging" }],
    }));
    platform = await getPlatformProxy({ configPath, persist: false });
    db = new D1SqlClient(platform.env.DB);
    const statements = readdirSync(DOMAIN_MIGRATIONS.dir).filter((file) => file.endsWith(".sql")).sort()
      .flatMap((file) => readFileSync(join(DOMAIN_MIGRATIONS.dir, file), "utf8").replace(/^\s*--.*$/gm, "").split(";"))
      .filter((sql) => sql.trim() !== "");
    await db.batch(statements.map((sql) => ({ sql })));
  }, 60_000);
  afterAll(async () => {
    await platform.dispose();
    rmSync(directory, { recursive: true });
  });

  beforeEach(async () => {
    now = NOW;
    await db.batch(["events", "event_actors", "event_exports", "event_tasks"].map((table) => ({ sql: `DELETE FROM ${table}` })));
    const staging = new BucketExportStaging(platform.env.STAGING);
    deps = {
      store: new SqlEventRetention(db), erasures: new SqlEventErasure(db), list: new BucketErasureList(platform.env.STAGING), staging,
      archive: new MemoryEventArchive(staging), settings: parseEventRetention({}), limits: STAGING_LIMITS, now: () => now, log: () => {},
    };
  });

  const call = (method: string, path: string, body?: unknown, secret: string | null = SECRET, token = SECRET) =>
    exporterApp(secret, () => deps).request(path, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });

  test("exports a day of 6,000 events, and erases a project from both stores on request", async () => {
    await db.execute(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 5999)
       INSERT INTO events (id, type, schema_version, project_id, timestamp, actor_type, data)
       SELECT 'e' || i, 'asset.deleted', 1, CASE i % 2 WHEN 1 THEN 'p1' ELSE 'p2' END, ?1 + i, 'system', '{}' FROM n`, [NOW - 40 * DAY],
    );
    await insertActor(db, "act_1", "p1", "u1", NOW - DAY);
    for (let i = 0; i < 8; i++) { await runExporter(deps); now += 10 * 60_000; }
    expect(await liveIds(db)).toEqual([]);
    expect(new Set(idsOf(deps.archive.rows)).size).toBe(6_000);
    expect((await platform.env.STAGING.list()).objects).toEqual([]);

    const res = await call("POST", "/erasures", { projectId: "p1" });
    expect([res.status, await res.json()]).toEqual([202, { changed: 1, complete: true }]);
    expect((await platform.env.STAGING.list()).objects.map((object) => object.key)).toEqual([expect.stringMatching(/^erasures\/[0-9a-f-]{36}\.json$/)]);
    await runExporter(deps);
    expect(new Set(deps.archive.rows.map((row) => row.project_id))).toEqual(new Set(["p2"]));
    await runExporter(deps);
    expect(await (await call("GET", "/status")).json()).toMatchObject({ oldestLiveEventAgeMs: null, oldestUnfinishedErasureAgeMs: null, unfinishedDays: 0 });
  }, 60_000);

  test("a damaged entry in the erasure list is counted, not skipped in silence", async () => {
    await platform.env.STAGING.put("erasures/bad.json", "{");
    expect((await deps.list.list()).unreadable).toBe(1);
    await platform.env.STAGING.delete("erasures/bad.json");
  });

  test("every route needs the secret, and is closed without one", async () => {
    for (const [method, path] of [["GET", "/status"], ["POST", "/erasures"], ["GET", "/nothing"]] as const) {
      const body = method === "POST" ? { projectId: "p1" } : undefined;
      expect((await call(method, path, body, SECRET, "wrong")).status).toBe(401);
      expect((await call(method, path, body, null)).status).toBe(503);
    }
    expect((await call("POST", "/erasures", { userId: "u", projectId: "p" })).status).toBe(400);
    expect((await call("GET", "/nothing")).status).toBe(404);
  });
});
