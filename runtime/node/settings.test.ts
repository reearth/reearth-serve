import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { loadConfig, type Env } from "./config";
import { objectionsOfCloud } from "./platform";
import { checkConnections, checkSettings } from "./settings";

const COMPLETE: Env = {
  BASE_URL: "https://files.example.com",
  SQLITE_PATH: "/data/serve.sqlite",
  INTERNAL_API_SECRET: "i".repeat(32),
  SIGNING_SECRET: "s".repeat(32),
  OIDC_ISSUER_URL: "https://id.example.com",
  OIDC_AUDIENCE: "serve",
  OBJECT_STORE_ENDPOINT: "https://s3.example.com",
  OBJECT_STORE_BUCKET: "files",
  OBJECT_STORE_ACCESS_KEY_ID: "key-id-value",
  OBJECT_STORE_SECRET_ACCESS_KEY: "secret-key-value",
};

test("complete settings raise nothing", () => {
  expect(checkSettings(COMPLETE)).toEqual({ errors: [], warnings: [] });
});

test.each([
  [{ EXTERNAL_DIRECTORY_URL: "https://dir.test", ADMITTED_WORKSPACES: "private-id,*" }, "ADMITTED_WORKSPACES"],
  [{ ADMITTED_WORKSPACES: "private-id" }, "ADMITTED_WORKSPACES needs EXTERNAL_DIRECTORY_URL"],
  [{ ADMITTED_WORKSPACES: "private-id", CERBOS_ENDPOINT: "https://pdp.test" }, "ADMITTED_WORKSPACES needs EXTERNAL_DIRECTORY_URL"],
])("rejects invalid workspace settings %o without printing ids", (settings, message) => {
  const env = { ...COMPLETE, ...settings };
  expect(() => loadConfig(env)).toThrow(message);
  expect(() => loadConfig(env)).not.toThrow(/private-id/);
});

test("every mistake is reported at once, without the values", () => {
  const { errors } = checkSettings({
    ...COMPLETE,
    OBJECT_STORE_BUCKET: "",
    DATABASE_URL: "https://user:hunter2@db.example.com",
    SQLITE_PATH: "",
    CONTAINER_LAUNCHER: "podman",
    DELIVERY_TOKEN_KEYS: "hunter2",
    THUMBNAIL_MAX_MEGAPIXELS: "many",
    STORAGE_QUOTA_PROJECT_BYTES: "1 GB",
    EVENT_LIVE_DAYS: "1",
    SERVICE_CLIENTS: "hunter2",
    COMPAT_UPSTREAMS: "hunter2",
    COMPAT_SECRET_KEYS: "hunter2",
    COMPAT_ARCHIVE_NOTICE: "hunter2",
  });
  const all = errors.join("\n");
  for (const name of ["OBJECT_STORE_BUCKET", "DATABASE_URL", "CONTAINER_LAUNCHER", "DELIVERY_TOKEN_KEYS", "THUMBNAIL_MAX_MEGAPIXELS", "STORAGE_QUOTA_PROJECT_BYTES", "EVENT_LIVE_DAYS", "SERVICE_CLIENTS", "COMPAT_UPSTREAMS", "COMPAT_SECRET_KEYS", "COMPAT_ARCHIVE_NOTICE"]) {
    expect(all).toContain(name);
  }
  expect(errors).toHaveLength(11);
  expect(all).not.toMatch(/hunter2|secret-key-value|podman/);
  expect(checkSettings({ ...COMPLETE, COMPAT_GCS_HOST: "https://gcs", THUMBNAIL_MAX_MEGAPIXELS: "many" }).errors).toHaveLength(2);
});

test("what a restart would lose, and what is off, is a warning", () => {
  const { errors, warnings } = checkSettings({ INTERNAL_API_SECRET: "short" });
  expect(errors).toEqual([]);
  expect(warnings.map((warning) => warning.split(" ")[0])).toEqual(["OBJECT_STORE_*", "neither", "INTERNAL_API_SECRET", "OIDC_ISSUER_URL"]);
  const internal = checkSettings({ ...COMPLETE, OBJECT_STORE_ENDPOINT: "http://store:7070", OBJECT_STORE_ALLOW_HTTP: "true" });
  expect(internal.warnings).toEqual([expect.stringContaining("OBJECT_STORE_PUBLIC_ENDPOINT")]);
});

test("one secret for two purposes is a warning", () => {
  const { warnings } = checkSettings({ ...COMPLETE, SIGNING_SECRET: COMPLETE.INTERNAL_API_SECRET });
  expect(warnings).toEqual([expect.stringContaining("are the same")]);
});

test("a cloud refuses what this machine would lose, and tokens made for other applications", () => {
  expect(objectionsOfCloud(loadConfig({ ...COMPLETE, SQLITE_PATH: "", DATABASE_URL: "https://db.example.com", DATABASE_AUTH_TOKEN: "t" }))).toEqual([]);
  expect(objectionsOfCloud(loadConfig({ OIDC_ISSUER_URL: "https://id.example.com" })).map((objection) => objection.split(" ")[0]))
    .toEqual(["DATABASE_URL", "OBJECT_STORE_*", "INTERNAL_API_SECRET", "OIDC_AUDIENCE"]);
});

let store: Server | undefined;
afterEach(() => store?.close());

test.each([
  [404, "NoSuchKey", []],
  [404, "NoSuchBucket", [expect.stringContaining("NoSuchBucket")]],
  [403, "AccessDenied", [expect.stringContaining("s3:ListBucket")]],
])("a store that answers %i %s", async (status, code, expected) => {
  store = createServer((_, response) => response.writeHead(status).end(`<Error><Code>${code}</Code></Error>`));
  await new Promise<void>((resolve) => store?.listen(0, "127.0.0.1", resolve));
  const config = loadConfig({ ...COMPLETE, OBJECT_STORE_ENDPOINT: `http://127.0.0.1:${(store.address() as AddressInfo).port}` });
  expect(await checkConnections(config)).toEqual(expected);
});

test("a database that does not answer is reported", async () => {
  const config = loadConfig({ DATABASE_URL: "http://127.0.0.1:1" });
  expect(await checkConnections(config)).toEqual([expect.stringMatching(/^the database is unavailable/)]);
});
