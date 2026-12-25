import { expect, test, vi } from "vitest";
import { createSqliteClient } from "./memory/sqlite-node";
import { FakeTransport } from "./memory/webhook-fixture";
import { EventRecorder } from "./sql/events";
import { SqlSiteHostStore } from "./sql/site-hosts";
import { buildWebhooks, parseWebhookSettings, type WebhookEnv } from "./webhooks";

const KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 1).toString("base64") } });

function build(env: WebhookEnv) {
  const sql = createSqliteClient();
  const allowed: string[][] = [];
  const deps = buildWebhooks(parseWebhookSettings(env), {
    sql, events: new EventRecorder(sql, { webhooks: true }), siteHosts: new SqlSiteHostStore(sql),
    hosts: { baseUrl: "https://serve.example.com", siteHostSuffix: undefined, siteFallbackOrigin: undefined, compatApiHost: undefined, compatObjectsHost: undefined, compatS3: null },
    transport: (hosts) => {
      allowed.push([...hosts]);
      return new FakeTransport();
    },
    wake: { send: async () => {} },
  });
  return { sql, deps, allowed };
}

test("webhooks are off without keys, and on with them", () => {
  expect(build({}).deps).toBeNull();
  expect(build({ WEBHOOK_SECRET_KEYS: "" }).deps).toBeNull();
  expect(build({ WEBHOOK_SECRET_KEYS: KEYS, WEBHOOK_ALLOWED_INTERNAL_HOSTS: "a.example.com" }).allowed).toEqual([["a.example.com"]]);
});

const SHORT = Buffer.alloc(31, 1).toString("base64");

test.each<[string, WebhookEnv, string[]]>([
  ["WEBHOOK_SECRET_KEYS", { WEBHOOK_SECRET_KEYS: "not-json-value" }, ["not-json-value"]],
  ["WEBHOOK_SECRET_KEYS", { WEBHOOK_SECRET_KEYS: '{"active":"only-active"}' }, ["only-active"]],
  ["WEBHOOK_SECRET_KEYS", { WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "named-key", keys: { "named-key": SHORT } }) }, ["named-key", SHORT]],
  ["WEBHOOK_SECRET_KEYS", { WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "absent-key", keys: JSON.parse(KEYS).keys }) }, ["absent-key", "k1"]],
  ["WEBHOOK_SECRET_KEYS", { WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "k1", keys: { k1: "***" } }) }, ["***", "k1"]],
  ["WEBHOOK_ALLOWED_INTERNAL_HOSTS", { WEBHOOK_SECRET_KEYS: KEYS, WEBHOOK_ALLOWED_INTERNAL_HOSTS: "a.example.com,receiver.internal" }, ["receiver.internal", "a.example.com"]],
  ["WEBHOOK_ALLOWED_INTERNAL_HOSTS", { WEBHOOK_SECRET_KEYS: KEYS, WEBHOOK_ALLOWED_INTERNAL_HOSTS: { host: "x" } as never }, ["object"]],
])("a bad %s leaves webhooks off and logs one error without the value: %j", (setting, env, values) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(build(env).deps).toBeNull();
    expect(build(env).deps).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0].join(" ");
    expect(line).toContain(setting);
    for (const value of values) expect(line).not.toContain(value);
  } finally {
    log.mockRestore();
  }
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
