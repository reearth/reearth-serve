import { afterEach, describe, expect, test, vi } from "vitest";
import { BearerCredential } from "../../core/auth/types";
import { createArchiveCache } from "../../core/archive";
import { buildDeps } from "./cloudflare-deps";

// The real launcher imports `cloudflare:workers`, which only exists inside workerd.
vi.mock("./container", () => ({ CloudflareContainerLauncher: class { constructor(readonly config: object) {} } }));

const archives = createArchiveCache();
const env = { BASE_URL: "https://api.example.test", ASSET_TTL_SECONDS: "3600" } as unknown as Env;

describe("buildDeps", () => {
  afterEach(() => vi.unstubAllGlobals());

  test.each(["ACCOUNTS_URL", "EXTERNAL_DIRECTORY_URL"])("with only %s set, the external directory identifies a signed-in caller", async (setting) => {
    const asked = vi.fn(async (_url: string) => Response.json({ id: "dir-user" }));
    vi.stubGlobal("fetch", asked);
    const { tenancy } = buildDeps({
      ...env, OIDC_ISSUER_URL: "https://idp.example.test/", OIDC_AUDIENCE: "serve", [setting]: "https://directory.example.test",
      KV: { get: async () => null, put: async () => {} },
    } as unknown as Env, archives);
    const { user } = await tenancy.enter({ kind: "user", sub: `idp|${setting}`, credential: new BearerCredential("t") });
    expect(user?.id).toBe("dir-user");
    expect(asked.mock.calls.map(([url]) => url)).toEqual(["https://directory.example.test/api/users/me"]);
  });

  test.each(["ACCOUNTS_URL", "EXTERNAL_DIRECTORY_URL"])("a binding named %s that is not a string is a config error naming it", (setting) => {
    expect(() => buildDeps({ ...env, [setting]: { get() {} } } as unknown as Env, archives)).toThrow(`${setting} must be a string`);
  });

  test("SERVICE_CLIENTS names the programs that may sign in", () => {
    const SERVICE_CLIENTS = '{"svc-a":{"sub":"svc-a@clients","workspaces":["ws1"],"role":"viewer"}}';
    const { auth } = buildDeps({ ...env, OIDC_ISSUER_URL: "https://idp.example.test/", OIDC_AUDIENCE: "serve", SERVICE_CLIENTS } as unknown as Env, archives);
    expect([...auth.serviceClients!.values()]).toEqual([{ id: "svc-a", sub: "svc-a@clients", workspaces: ["ws1"], role: "viewer" }]);
  });

  test("a program reaches only admitted workspaces in its entry", async () => {
    const { auth, tenancy } = buildDeps({
      ...env, OIDC_ISSUER_URL: "https://idp.example.test/", OIDC_AUDIENCE: "serve",
      EXTERNAL_DIRECTORY_URL: "https://directory.example.test", ADMITTED_WORKSPACES: "ws1",
      SERVICE_CLIENTS: '{"svc-a":{"sub":"svc-a@clients","workspaces":["ws1","ws2"],"role":"viewer"}}',
    }, archives);
    const { scope } = await tenancy.enter({ kind: "service", client: auth.serviceClients!.get("svc-a")! });
    expect((await scope.members.listForCaller()).map((m) => m.workspaceId)).toEqual(["ws1"]);
    expect(await scope.members.find("ws2", "service:svc-a")).toBeNull();
  });

  test("a SIGNING_SECRET under 32 characters is not used", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const secretOf = (SIGNING_SECRET: string) => buildDeps({ ...env, SIGNING_SECRET }, archives).signingSecret;
    expect([secretOf("s".repeat(31)), secretOf("s".repeat(32))]).toEqual([undefined, "s".repeat(32)]);
    vi.restoreAllMocks();
  });

  test("the cleanup starts jobs again only with CLEANUP_SCHEDULED=true and a secret that containers can start with", () => {
    const scheduled = (CLEANUP_SCHEDULED?: string, INTERNAL_API_SECRET?: string) =>
      buildDeps({ ...env, CLEANUP_SCHEDULED, INTERNAL_API_SECRET }, archives).cleanupScheduled;
    expect([undefined, "", "false", "TRUE", "1", "true"].map((value) => scheduled(value, "s".repeat(32)))).toEqual([false, false, false, false, false, true]);
    expect([undefined, "", "s".repeat(31)].map((secret) => scheduled("true", secret))).toEqual([false, false, false]);
  });

  test("R2_SCOPED_CREDENTIALS reaches the launcher as set", () => {
    for (const R2_SCOPED_CREDENTIALS of ["true", "false", "yes", undefined]) {
      expect(buildDeps({ ...env, R2_SCOPED_CREDENTIALS }, archives).containers).toMatchObject({ config: { scopedCredentials: R2_SCOPED_CREDENTIALS } });
    }
  });

  test("COMPAT_GCS_HOST takes a bare host[:port]", () => {
    expect(buildDeps(env, archives).compatApiHost).toBeUndefined();
    expect(buildDeps({ ...env, COMPAT_GCS_HOST: "storage.example.test:8443" }, archives).compatApiHost).toBe("storage.example.test:8443");
  });

  test("a COMPAT_GCS_HOST with a scheme or path is a config error naming the setting", () => {
    for (const bad of ["https://storage.example.test", "storage.example.test/gcs"]) {
      expect(() => buildDeps({ ...env, COMPAT_GCS_HOST: bad }, archives)).toThrow(/COMPAT_GCS_HOST/);
    }
  });

  test("the storage quotas reach the uploads, and a malformed one is a config error naming the setting", async () => {
    const DB = {
      prepare: () => ({ bind() { return this; }, all: async () => ({ results: [{ scope: "project:p1", used: 90 }], meta: {} }) }),
    };
    const { storageUsage } = buildDeps({ ...env, DB, STORAGE_QUOTA_PROJECT_BYTES: "100" } as unknown as Env, archives);
    await expect(storageUsage.admit(["project:p1"], 10)).resolves.toBeUndefined();
    await expect(storageUsage.admit(["project:p1"], 11)).rejects.toThrow("Storage quota exceeded");
    for (const setting of ["STORAGE_QUOTA_PROJECT_BYTES", "STORAGE_QUOTA_WORKSPACE_BYTES", "STORAGE_QUOTA_ANONYMOUS_BYTES"]) {
      expect(() => buildDeps({ ...env, [setting]: "10GB" } as unknown as Env, archives)).toThrow(setting);
    }
  });

  test("a compat host on the BASE_URL host, or one host for both, is a config error naming the setting", () => {
    expect(() => buildDeps({ ...env, COMPAT_GCS_HOST: "api.example.test" }, archives)).toThrow(/COMPAT_GCS_HOST/);
    expect(() => buildDeps({ ...env, COMPAT_OBJECTS_HOST: "example.test" }, archives)).toThrow(/COMPAT_OBJECTS_HOST/);
    expect(() => buildDeps({ ...env, COMPAT_GCS_HOST: "storage.example.test", COMPAT_OBJECTS_HOST: "storage.example.test" }, archives))
      .toThrow(/COMPAT_OBJECTS_HOST/);
  });

  test("COMPAT_UPSTREAMS gives a profile to its own project, and a partial one is a config error without its secret", () => {
    const profile = { endpoint: "https://store.example.test", region: "auto", bucket: "old", accessKeyId: "AK", secretAccessKey: "upstream-secret", projectId: "p1" };
    expect(buildDeps(env, archives)).toMatchObject({ compatUpstreams: null, compatNotice: null });
    const { compatUpstreams } = buildDeps({ ...env, COMPAT_UPSTREAMS: JSON.stringify({ old: profile }) } as unknown as Env, archives);
    expect([compatUpstreams!.find("old", "p1")?.name, compatUpstreams!.find("old", "p2")]).toEqual(["old", null]);
    const start = () => buildDeps({ ...env, COMPAT_UPSTREAMS: JSON.stringify({ old: { ...profile, bucket: "" } }) } as unknown as Env, archives);
    expect(start).toThrow(/COMPAT_UPSTREAMS/);
    expect(start).not.toThrow(/upstream-secret/);
    expect(() => buildDeps({ ...env, COMPAT_NOTICE_KEY: "{}" } as unknown as Env, archives)).toThrow(/COMPAT_ARCHIVE_NOTICE/);
  });

  test("anonymous upload on a public BASE_URL is a config error unless ANONYMOUS_UPLOAD_IN_PRODUCTION is \"true\"", () => {
    expect(buildDeps(env, archives).anonymousUploadEnabled).toBe(false);
    expect(() => buildDeps({ ...env, ANONYMOUS_UPLOAD_ENABLED: "true" }, archives)).toThrow(/ANONYMOUS_UPLOAD_IN_PRODUCTION/);
    expect(buildDeps({ ...env, ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true" }, archives)
      .anonymousUploadEnabled).toBe(true);
    expect(buildDeps({ ...env, BASE_URL: "http://localhost:8787", ANONYMOUS_UPLOAD_ENABLED: "true" }, archives)
      .anonymousUploadEnabled).toBe(true);
  });

  test("blob storage is off unless BLOB_STORAGE_ENABLED is \"true\", and the backfill needs it", () => {
    const backfill = { ...env, INTEGRITY_BACKFILL_ENABLED: "true" };
    expect(buildDeps(backfill, archives)).toMatchObject({ blobStorageEnabled: false, backfillSettings: { enabled: false } });
    expect(buildDeps({ ...backfill, BLOB_STORAGE_ENABLED: "1" }, archives).blobStorageEnabled).toBe(false);
    expect(buildDeps({ ...backfill, BLOB_STORAGE_ENABLED: "true" }, archives))
      .toMatchObject({ blobStorageEnabled: true, backfillSettings: { enabled: true } });
  });

  test("an objects host under the site-host suffix, the API host or the BASE_URL host is a config error naming the setting", () => {
    expect(() => buildDeps({ ...env, SITE_HOST_SUFFIX: ".sites.example.net", SITE_REGISTRABLE_DOMAIN: "example.net", COMPAT_OBJECTS_HOST: "o.sites.example.net" }, archives)).toThrow(/COMPAT_OBJECTS_HOST/);
    expect(() => buildDeps({ ...env, COMPAT_GCS_HOST: "storage.example.test", COMPAT_OBJECTS_HOST: "objects.storage.example.test" }, archives)).toThrow(/COMPAT_OBJECTS_HOST/);
    expect(() => buildDeps({ ...env, COMPAT_OBJECTS_HOST: `objects.${new URL(env.BASE_URL).hostname}` }, archives)).toThrow(/COMPAT_OBJECTS_HOST/);
  });

  test("a request hashes at most 2 GiB, and one write stores at most what R2 takes in one put", () => {
    expect(buildDeps(env, archives).limits).toMatchObject({ hashedBytesPerRequest: 2 * 1024 ** 3, storedBytesPerRequest: 5 * 1024 ** 3 - 5 * 1024 ** 2 });
  });

  test.each([["on", true], ["off", false], [undefined, false]])("ORIGINAL_VERSIONS=%s: a new asset is given a version 0: %s", async (setting, given) => {
    const batch = vi.fn(async (statements: { sql: string }[]) => statements.map(() => ({ results: [], meta: { changes: 1 } })));
    const DB = { batch, prepare: (sql: string) => ({ bind: () => ({ sql }) }) };
    const { writes, originalVersions } = buildDeps({ ...env, DB, ORIGINAL_VERSIONS: setting } as unknown as Env, archives);
    await writes.createAsset({ asset: { id: "3f9a1c2b4d5e6f70", filename: "a.txt", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 0 } });
    const written = batch.mock.calls[0][0].map((s) => s.sql);
    expect(written.some((sql) => /^\s*UPDATE assets\s+SET original_version_id/.test(sql))).toBe(given);
    expect(originalVersions.mode).toBe(setting ?? "off");
  });
});
