import { afterEach, describe, expect, test, vi } from "vitest";
import { BearerCredential } from "../../core/auth/types";
import { createArchiveCache } from "../../core/archive";
import { buildDeps } from "./cloudflare-deps";

// The real launcher imports `cloudflare:workers`, which only exists inside workerd.
vi.mock("./container", () => ({ CloudflareContainerLauncher: class {} }));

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

  test("COMPAT_GCS_HOST takes a bare host[:port]", () => {
    expect(buildDeps(env, archives).compatApiHost).toBeUndefined();
    expect(buildDeps({ ...env, COMPAT_GCS_HOST: "storage.example.test:8443" }, archives).compatApiHost).toBe("storage.example.test:8443");
  });

  test("a COMPAT_GCS_HOST with a scheme or path is a config error naming the setting", () => {
    for (const bad of ["https://storage.example.test", "storage.example.test/gcs"]) {
      expect(() => buildDeps({ ...env, COMPAT_GCS_HOST: bad }, archives)).toThrow(/COMPAT_GCS_HOST/);
    }
  });

  test("a compat host on the BASE_URL host, or one host for both, is a config error naming the setting", () => {
    expect(() => buildDeps({ ...env, COMPAT_GCS_HOST: "api.example.test" }, archives)).toThrow(/COMPAT_GCS_HOST/);
    expect(() => buildDeps({ ...env, COMPAT_OBJECTS_HOST: "example.test" }, archives)).toThrow(/COMPAT_OBJECTS_HOST/);
    expect(() => buildDeps({ ...env, COMPAT_GCS_HOST: "storage.example.test", COMPAT_OBJECTS_HOST: "storage.example.test" }, archives))
      .toThrow(/COMPAT_OBJECTS_HOST/);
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
});
