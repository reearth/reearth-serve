import { globSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const SECRETS = [
  "COMPAT_NOTICE_KEY", "COMPAT_SECRET_KEYS", "COMPAT_UPSTREAMS", "DATABASE_AUTH_TOKEN", "DELIVERY_TOKEN_KEYS", "EVENT_ERASURE_SECRET",
  "INTERNAL_API_SECRET", "OBJECT_STORE_ACCESS_KEY_ID", "OBJECT_STORE_SECRET_ACCESS_KEY", "SIGNING_SECRET", "WEBHOOK_SECRET_KEYS",
];

/** Anyone who may read the description of a deployment may see these. */
const PLAIN = `
  ACCEPT_MORE_ARCHIVE_FORMATS ACCOUNTS_URL ADMITTED_WORKSPACES ANONYMOUS_UPLOAD_ENABLED ANONYMOUS_UPLOAD_IN_PRODUCTION ASSET_TTL_SECONDS
  AUTHORIZATION_SLOW_LOG_MS AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_REGION BASE_URL BLOB_STORAGE_ENABLED CERBOS_ENDPOINT
  CLEANUP_SCHEDULED
  CLOUD_RUN_EXTRACTOR_JOB CLOUD_RUN_THUMBNAIL_JOB COMPAT_ARCHIVE_NOTICE COMPAT_GCS_HOST COMPAT_OBJECTS_HOST COMPAT_S3_HOST
  COMPAT_S3_REGION COMPAT_SIGNED_PATH_PREFIX CONTAINER_CALLBACK_URL CONTAINER_EXTRACTOR_CPUS CONTAINER_EXTRACTOR_IMAGE
  CONTAINER_EXTRACTOR_MEMORY_MB CONTAINER_LAUNCHER CONTAINER_MAX_RUNNING CONTAINER_NETWORK CONTAINER_THUMBNAIL_CPUS
  CONTAINER_THUMBNAIL_IMAGE CONTAINER_THUMBNAIL_MEMORY_MB CONTAINER_THUMBNAIL_TIMEOUT_SECONDS CREDENTIALED_ORIGINS
  DATABASE_ALLOW_HTTP DATABASE_URL DOCKER_HOST ECS_CLUSTER ECS_EXTRACTOR_TASK_DEFINITION ECS_SECURITY_GROUPS ECS_SUBNETS
  ECS_THUMBNAIL_TASK_DEFINITION EVENT_ARCHIVE_DAYS EVENT_LIVE_DAYS EXTERNAL_DIRECTORY_URL EXTRACTION_STUCK_THRESHOLD_SECONDS
  HTTP2 INTEGRITY_BACKFILL_BATCH_SIZE INTEGRITY_BACKFILL_ENABLED INTERNAL_PORT OBJECT_STORE_ALLOW_HTTP OBJECT_STORE_BUCKET
  OBJECT_STORE_ENDPOINT OBJECT_STORE_PATH_STYLE OBJECT_STORE_PUBLIC_ENDPOINT OBJECT_STORE_REGION OIDC_AUDIENCE OIDC_ISSUER_URL
  ORIGINAL_VERSIONS PORT REQUEST_LOG REQUIRE_EXTERNAL_DIRECTORY SERVE_ALL_ARCHIVES_ON_ARRIVAL SERVE_MISSED_ENTRIES_FROM_ORIGINAL SERVE_SIDE SERVICE_CLIENTS
  SITE_DNS_RESOLVER_URL SITE_DOMAIN_IS_PUBLIC_SUFFIX SITE_FALLBACK_ORIGIN SITE_HOST_SUFFIX SITE_REGISTRABLE_DOMAIN SQLITE_PATH
  STOP_TIMEOUT_SECONDS STORAGE_QUOTA_ANONYMOUS_BYTES STORAGE_QUOTA_PROJECT_BYTES STORAGE_QUOTA_WORKSPACE_BYTES
  THUMBNAIL_MAX_MEGAPIXELS TRUSTED_PROXY_HOPS TRUST_PROXY WEBHOOK_ALLOWED_INTERNAL_HOSTS
`.trim().split(/\s+/);

const sources = globSync(["core/**/*.ts", "adapters/**/*.ts", "runtime/{node,aws,gcp}/**/*.ts"], {
  exclude: (path) => /\.test\.ts$|^adapters\/cloudflare|test-database\.ts$/.test(String(path)),
});

/** What the servers read as `env.NAME` or `(env, "NAME"`. */
function settingsRead(): string[] {
  const names = sources.flatMap((path) =>
    [...readFileSync(path, "utf8").split(/^if \(import\.meta\.vitest/m)[0].matchAll(/\benv\??\.([A-Z][A-Z0-9_]+)|\benv, "([A-Z][A-Z0-9_]+)"/g)].map(([, a, b]) => a ?? b));
  return [...new Set(names)].sort();
}

/** Read by a name that is put together, so the search does not find them. */
const NOT_FOUND = ["STORAGE_QUOTA_ANONYMOUS_BYTES", "STORAGE_QUOTA_PROJECT_BYTES", "STORAGE_QUOTA_WORKSPACE_BYTES"];

test("every setting that the search finds is known as a secret or as one that may be read, and it finds the known ones", () => {
  const found = settingsRead();
  expect([...SECRETS, ...PLAIN].filter((name) => !found.includes(name))).toEqual(NOT_FOUND);
  expect(found.filter((name) => !SECRETS.includes(name) && !PLAIN.includes(name))).toEqual([]);
});

test.each(["aws", "gcp"])("the %s module refuses every secret as a plain setting", (cloud) => {
  const refused = readFileSync(`deploy/terraform/${cloud}/variables.tf`, "utf8").matchAll(/setintersection\(keys\(var\.settings\), \[([^\]]*)\]/g);
  expect([...refused].flatMap(([, names]) => [...names.matchAll(/"([^"]+)"/g)].map(([, name]) => name)).sort()).toEqual(SECRETS);
});

test.each([
  "wrangler.toml", "deploy/docker/compose.yaml", "deploy/terraform/aws/server.tf", "deploy/terraform/gcp/server.tf",
])("%s sets CLEANUP_SCHEDULED, because a cron comes with it", (path) => {
  expect(readFileSync(path, "utf8")).toMatch(/^ *CLEANUP_SCHEDULED *[:=] "true"$/m);
});
