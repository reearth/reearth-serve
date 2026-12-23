import { describe, expect, test, vi } from "vitest";
import { createArchiveCache } from "../../core/archive";
import { buildDeps } from "./cloudflare-deps";

// The real launcher imports `cloudflare:workers`, which only exists inside workerd.
vi.mock("./container", () => ({ CloudflareContainerLauncher: class {} }));

const archives = createArchiveCache();
const env = { BASE_URL: "https://api.example.test", ASSET_TTL_SECONDS: "3600" } as unknown as Env;

describe("buildDeps", () => {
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
});
