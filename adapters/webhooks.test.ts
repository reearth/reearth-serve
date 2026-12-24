import { expect, test } from "vitest";
import { createSqliteClient } from "./memory/sqlite-node";
import { FakeTransport } from "./memory/webhook-fixture";
import { EventRecorder } from "./sql/events";
import { SqlSiteHostStore } from "./sql/site-hosts";
import { buildWebhooks, type WebhookEnv } from "./webhooks";

const KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 1).toString("base64") } });

function build(env: WebhookEnv) {
  const sql = createSqliteClient();
  const allowed: string[][] = [];
  const deps = buildWebhooks(env, {
    sql, events: new EventRecorder(sql, { webhooks: true }), siteHosts: new SqlSiteHostStore(sql),
    hosts: { baseUrl: "https://serve.example.com", siteHostSuffix: undefined, siteFallbackOrigin: undefined, compatApiHost: undefined, compatObjectsHost: undefined },
    transport: (hosts) => {
      allowed.push([...hosts]);
      return new FakeTransport();
    },
    wake: { send: async () => {} },
  });
  return { sql, deps, allowed };
}

test("webhooks are off without keys, and a malformed setting is an error", () => {
  expect(build({}).deps).toBeNull();
  expect(build({ WEBHOOK_SECRET_KEYS: "" }).deps).toBeNull();
  expect(() => build({ WEBHOOK_SECRET_KEYS: "{}" })).toThrow("WEBHOOK_SECRET_KEYS");
  expect(() => build({ WEBHOOK_SECRET_KEYS: KEYS, WEBHOOK_ALLOWED_INTERNAL_HOSTS: "10.0.0.1" })).toThrow("WEBHOOK_ALLOWED_INTERNAL_HOSTS");
  expect(build({ WEBHOOK_SECRET_KEYS: KEYS, WEBHOOK_ALLOWED_INTERNAL_HOSTS: "a.example.com" }).allowed).toEqual([["a.example.com"]]);
});

test("a verified custom domain of any project is refused; an unverified or released claim is not", async () => {
  const { sql, deps } = build({ WEBHOOK_SECRET_KEYS: KEYS });
  for (const [hostname, verified, released] of [["live.example.org", 1, null], ["claimed.example.org", null, null], ["released.example.org", 1, 1]] as const) {
    await sql.execute(
      `INSERT INTO site_hosts (hostname, asset_id, project_id, kind, verified_at, released_at, previews, created_at)
       VALUES (?1, 'a1', 'p1', 'custom', ?2, ?3, 0, 1)`, [hostname, verified, released],
    );
  }
  const allowed = async (host: string) => (await deps!.policy(`https://${host}/`)) !== null;
  expect(await allowed("live.example.org")).toBe(false);
  expect(await allowed("claimed.example.org")).toBe(true);
  expect(await allowed("released.example.org")).toBe(true);
  expect(await allowed("serve.example.com")).toBe(false);
});
