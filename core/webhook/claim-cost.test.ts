import { expect, test, vi } from "vitest";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import type { SqlClient } from "../sql/port";
import { webhookWorld } from "../../adapters/memory/webhook-fixture";
import { deliverDue } from "./deliver";
import { EventRecorder } from "../../adapters/sql/events";
import { claimStatements } from "../../adapters/sql/webhooks-claim";
import { failOwedStatement, SqlWebhookStore } from "../../adapters/sql/webhooks";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const NOW = Date.UTC(2026, 11, 24);

/** `projects` with two webhooks each, a fifth of them slow, `owed` due deliveries for each webhook, and 100 finished ones. */
async function world(projects: number, owed: number) {
  const db = createSqliteClient();
  const numbers = (n: number) => `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${n})`;
  await db.batch([
    { sql: `INSERT INTO projects (id, name, created_at, updated_at, owner_id) ${numbers(projects)} SELECT 'p' || i, 'P', 1, 1, 'u' FROM n` },
    { sql: `INSERT INTO webhook_endpoints (id, project_id, url, events, secret, slow_at, created_at, updated_at)
            ${numbers(projects * 2)} SELECT 'wh_' || i, 'p' || (i / 2), 'https://a.example.com/', '["*"]', 's', CASE WHEN i % 5 = 0 THEN ${NOW} END, 1, 1 FROM n` },
    ...[["pending", owed], ["succeeded", 100]].map(([state, each]) => ({
      sql: `INSERT INTO webhook_deliveries (id, endpoint_id, project_id, event_id, event_type, kind, state, next_attempt_at, created_at, updated_at)
            ${numbers(Number(each))} SELECT '${state}' || w.id || '_' || i, w.id, w.project_id, '${state}' || i, 'asset.created', 'event', '${state}', 0, ${NOW}, 1
              FROM webhook_endpoints w, n`,
    })),
  ]);
  return { db, store: new SqlWebhookStore(db, EventRecorder.off(db)) };
}

test("a full run of 200 attempts stays below 10,000 calls", async () => {
  const w = await webhookWorld();
  for (let p = 0; p < 10; p++) {
    await w.addProject(`p${p}`);
    await w.addEndpoint(`p${p}`, `https://h${p}.example.com/`);
    await w.addEvents(`p${p}`, 30);
  }
  let calls = 0;
  let statements = 0;
  const db: SqlClient = {
    execute: (sql, args) => { calls++; statements++; return w.db.execute(sql, args); },
    batch: (all) => { calls++; statements += all.length; return w.db.batch(all); },
  };
  w.transport.answer = () => ({ status: 500, retryAfter: null });
  const { attempted } = await deliverDue({ ...w.deps, store: new SqlWebhookStore(db, new EventRecorder(db, { webhooks: true })) }, { attempts: 200, concurrency: 5 });
  expect(attempted).toBe(200);
  expect(calls, `${calls} calls, ${statements} statements`).toBeLessThan(2_000);
}, 120_000);

test("neither the claim nor the weekly end reads finished rows", async () => {
  const { db } = await world(3, 3);
  for (const { sql, args } of [claimStatements(NOW, 5, 4, "t")[0], failOwedStatement(NOW, 500, NOW)]) {
    const { rows } = await db.execute(`EXPLAIN QUERY PLAN ${sql}`, args);
    const scans = rows.map(({ detail }) => String(detail)).filter((detail) => /^(SCAN|SEARCH) (webhook_deliveries|[dnqbh])\b/.test(detail));
    expect(scans.filter((detail) => /^SCAN/.test(detail) && !/_(due|owed|sending)\b/.test(detail))).toEqual([]);
  }
});
