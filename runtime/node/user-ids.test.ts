import { SignJWT, type JWTVerifyGetKey } from "jose";
import { expect, test } from "vitest";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { createApp } from "../../core/app";
import type { Tenancy } from "../../core/tenancy/port";
import { buildNodeRuntime } from "./deps";

const ISSUER = "https://issuer.example.test/";
const TOKEN_SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const ERASURE = "the-secret-of-the-erasure-route-0";
const KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 9).toString("base64") } });
const SUBJECT = "idp|person";
const USER = "directory-user-1";

/** As with an external directory, whose user ID is not the subject of the token. */
const inDirectory = (tenancy: Tenancy): Tenancy => ({
  async enter(caller) {
    const { user, scope } = await tenancy.enter(caller);
    return { user: user && { ...user, id: USER }, scope };
  },
});

async function start() {
  const sql = createSqliteClient();
  const { deps } = buildNodeRuntime({
    BASE_URL: "https://serve.example.test", OIDC_ISSUER_URL: ISSUER, SITE_HOST_SUFFIX: ".sites.example.net", SITE_REGISTRABLE_DOMAIN: "example.net",
    COMPAT_GCS_HOST: "storage.example.test", COMPAT_S3_HOST: "s3.example.test", COMPAT_S3_REGION: "auto", COMPAT_SECRET_KEYS: KEYS,
    WEBHOOK_SECRET_KEYS: KEYS, EVENT_ERASURE_SECRET: ERASURE,
  }, sql);
  deps.webhooks!.transport = { checkAddress: async () => null, send: async () => ({ status: 204, retryAfter: null }) };
  deps.auth = { issuer: ISSUER, jwks: (async () => TOKEN_SECRET) as unknown as JWTVerifyGetKey };
  deps.tenancy = inDirectory(deps.tenancy);
  const app = createApp(deps);
  const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject(SUBJECT).setExpirationTime("1h").sign(TOKEN_SECRET);
  const post = async (path: string, body: object, bearer = token) => {
    const res = await app.request(`https://serve.example.test/api${path}`, {
      method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
    });
    const answer = await res.json() as Record<string, any>;
    expect(res.ok, `${path}: ${JSON.stringify(answer)}`).toBe(true);
    return answer;
  };
  /** The tables that hold `value` in any column. */
  const holding = async (value: string) => {
    const { rows } = await sql.execute("SELECT name FROM sqlite_master WHERE type = 'table'");
    const tables = await Promise.all(rows.map(async ({ name }) => ({ name: name as string, rows: (await sql.execute(`SELECT * FROM "${name}"`)).rows })));
    return tables.filter((table) => JSON.stringify(table.rows).includes(value)).map((table) => table.name).sort();
  };
  return { deps, post, holding };
}

test("what a person did is stored under their user ID, never the subject of their token, and an erasure finds it", async () => {
  const { deps, post, holding } = await start();
  const { workspace } = await post("/v1/workspaces", { name: "W" });
  const { project } = await post("/v1/projects", { name: "P", workspaceId: workspace.id });
  await deps.metadata.save({
    id: "a1", filename: "site.zip", contentType: "application/zip", size: 1, createdAt: 1, expiresAt: 0,
    type: "archive", archiveFormat: "zip", status: "ready", projectId: project.id,
  }, 0);
  await post("/v1/assets/a1/hosts", { hostname: "flood-map" });
  await post(`/v1/projects/${project.id}/webhooks`, { url: "https://hooks.example.com/x", events: ["*"] });

  await post(`/v1/projects/${project.id}/compat/buckets`, { name: "media-files" });
  for (const protocol of ["gcs", "s3"]) await post(`/v1/projects/${project.id}/compat/credentials`, { bucket: "media-files", role: "viewer", protocol });

  expect(await holding(SUBJECT)).toEqual([]);
  expect(await holding(USER)).toEqual(["compat_access_keys", "compat_credentials", "event_actors", "members", "projects", "site_hosts"]);

  await post("/internal/events/erasures", { userId: USER }, ERASURE);
  expect(await holding(USER)).toEqual(["members", "projects"]);
});
