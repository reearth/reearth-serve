import type { MiddlewareHandler } from "hono";
import { parseBucketName, parseCompatHost, type BucketName } from "./model";

export type CompatHostConfig = { api: string | undefined; objects: string | undefined };

export type CompatHost =
  | { kind: "gcs-api" }
  | { kind: "gcs-api-virtual-host" }
  | { kind: "objects-path-style" }
  | { kind: "objects-virtual-host"; bucket: BucketName }
  | { kind: "objects-no-bucket" };

function hostname(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function checkObjectsHost(objects: string, others: { name: string; setting: string }[]): void {
  const name = hostname(objects);
  for (const other of others) {
    if (overlaps(name, hostname(other.name))) {
      throw new Error(`COMPAT_OBJECTS_HOST "${objects}" overlaps the ${other.setting} host "${other.name}"`);
    }
  }
}

export function parseCompatHosts(
  env: { api: string | undefined; objects: string | undefined },
  { baseUrl, siteHostSuffix }: { baseUrl: string; siteHostSuffix: string | undefined },
): CompatHostConfig {
  const cfg = { api: parseCompatHost(env.api), objects: parseCompatHost(env.objects, "COMPAT_OBJECTS_HOST") };
  const apex = new URL(baseUrl).host;
  if (classifyCompatHost(apex, { api: cfg.api, objects: undefined })) {
    throw new Error(`COMPAT_GCS_HOST "${cfg.api}" is the BASE_URL host "${apex}"`);
  }
  if (classifyCompatHost(apex, { api: undefined, objects: cfg.objects })) {
    throw new Error(`COMPAT_OBJECTS_HOST "${cfg.objects}" covers the BASE_URL host "${apex}"`);
  }
  if (cfg.api && cfg.objects && hostname(cfg.api) === hostname(cfg.objects)) {
    throw new Error(`COMPAT_GCS_HOST "${cfg.api}" is the same host as COMPAT_OBJECTS_HOST "${cfg.objects}"`);
  }
  const siteHost = siteHostSuffix?.trim() ? hostname(siteHostSuffix.trim().replace(/^\./, "")) : null;
  if (cfg.api && siteHost && `.${siteHost}`.endsWith(`.${hostname(cfg.api)}`)) {
    throw new Error(`COMPAT_GCS_HOST "${cfg.api}" covers the SITE_HOST_SUFFIX host "${siteHost}"`);
  }
  if (cfg.objects) {
    checkObjectsHost(cfg.objects, [
      { name: apex, setting: "BASE_URL" },
      ...(cfg.api ? [{ name: cfg.api, setting: "COMPAT_GCS_HOST" }] : []),
      ...(siteHost ? [{ name: siteHost, setting: "SITE_HOST_SUFFIX" }] : []),
    ]);
  }
  return cfg;
}

export function classifyCompatHost(host: string | null | undefined, cfg: CompatHostConfig): CompatHost | null {
  if (!host) return null;
  const name = hostname(host);
  const api = cfg.api && hostname(cfg.api);
  if (api && name === api) return { kind: "gcs-api" };
  const objects = cfg.objects && hostname(cfg.objects);
  if (objects && name === objects) return { kind: "objects-path-style" };
  if (objects && name.endsWith(`.${objects}`)) {
    const bucket = parseBucketName(name.slice(0, -objects.length - 1));
    return bucket ? { kind: "objects-virtual-host", bucket } : { kind: "objects-no-bucket" };
  }
  if (api && name.endsWith(`.${api}`) && parseBucketName(name.slice(0, -api.length - 1))) return { kind: "gcs-api-virtual-host" };
  return null;
}

export function compatHostMiddleware(
  cfg: CompatHostConfig,
  serve: (host: CompatHost, req: Request) => Response | Promise<Response>,
): MiddlewareHandler {
  return async (c, next) => {
    const host = classifyCompatHost(c.req.header("Host"), cfg);
    if (!host) return next();
    return serve(host, c.req.raw);
  };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const { isSiteHost } = await import("../site/middleware");

  const cfg: CompatHostConfig = { api: "storage.example.com", objects: "objects.example.com" };

  test.each<[string, CompatHostConfig, CompatHost | null]>([
    ["storage.example.com", cfg, { kind: "gcs-api" }],
    ["STORAGE.Example.COM", cfg, { kind: "gcs-api" }],
    ["storage.example.com:8443", cfg, { kind: "gcs-api" }],
    ["storage.example.com.", cfg, { kind: "gcs-api" }],
    ["storage.example.com.:8443", cfg, { kind: "gcs-api" }],
    ["objects.example.com.", cfg, { kind: "objects-path-style" }],
    ["media.objects.example.com.:443", cfg, { kind: "objects-virtual-host", bucket: "media" as BucketName }],
    ["storage.example.com..", cfg, null],
    ["storage.localhost:8788", { api: "storage.localhost:8788", objects: undefined }, { kind: "gcs-api" }],
    ["storage.localhost", { api: "storage.localhost:8788", objects: undefined }, { kind: "gcs-api" }],
    ["objects.example.com", cfg, { kind: "objects-path-style" }],
    ["media.objects.example.com", cfg, { kind: "objects-virtual-host", bucket: "media" as BucketName }],
    ["Media.Objects.Example.com:443", cfg, { kind: "objects-virtual-host", bucket: "media" as BucketName }],
    ["my.dotted.bucket.objects.example.com", cfg, { kind: "objects-virtual-host", bucket: "my.dotted.bucket" as BucketName }],
    ["ab.objects.example.com", cfg, { kind: "objects-no-bucket" }],
    ["goog-x.objects.example.com", cfg, { kind: "objects-no-bucket" }],
    ["xobjects.example.com", cfg, null],
    ["storage.example.com.evil.test", cfg, null],
    ["example.com", cfg, null],
    ["", cfg, null],
    ["storage.example.com", { api: undefined, objects: undefined }, null],
    ["media.objects.example.com", { api: "storage.example.com", objects: undefined }, null],
    ["media.storage.example.com", cfg, { kind: "gcs-api-virtual-host" }],
    ["media.storage.localhost:8788", { api: "storage.localhost:8788", objects: undefined }, { kind: "gcs-api-virtual-host" }],
    ["ab.storage.example.com", cfg, null],
  ])("%s", (host, config, expected) => {
    expect(classifyCompatHost(host, config)).toEqual(expected);
  });

  test.each<[string, string | undefined, string | undefined, string]>([
    ["https://example.com", "example.com", undefined, "COMPAT_GCS_HOST"],
    ["http://localhost:8788", "localhost:9000", undefined, "COMPAT_GCS_HOST"],
    ["https://example.com", undefined, "example.com", "COMPAT_OBJECTS_HOST"],
    ["https://media.objects.example.com", undefined, "objects.example.com", "COMPAT_OBJECTS_HOST"],
    ["https://example.com", "storage.example.com", "storage.example.com:8443", "COMPAT_OBJECTS_HOST"],
  ])("BASE_URL %s with COMPAT_GCS_HOST %s and COMPAT_OBJECTS_HOST %s is a config error naming %s", (baseUrl, api, objects, setting) => {
    expect(() => parseCompatHosts({ api, objects }, { baseUrl, siteHostSuffix: undefined })).toThrow(setting);
  });

  test.each<[string, string | undefined, string | undefined, string, string]>([
    ["https://serve.example.com", undefined, ".sites.example.com", "objects.sites.example.com", "under the site-host suffix"],
    ["https://serve.example.com", undefined, ".sites.example.com", "sites.example.com", "the site-host suffix's base"],
    ["https://serve.example.com", undefined, ".a.objects.example.com", "objects.example.com", "over the site-host suffix"],
    ["https://serve.example.com", undefined, undefined, "objects.serve.example.com", "under the BASE_URL host"],
    ["https://serve.example.com", "storage.example.com", undefined, "objects.storage.example.com", "under the API host"],
    ["https://serve.example.com", "media.objects.example.com", undefined, "objects.example.com", "over the API host"],
    ["http://localhost:8788", "storage.localhost:8788", ".localhost:8788", "objects.localhost:8788", "under the BASE_URL host"],
  ])("BASE_URL %s, COMPAT_GCS_HOST %s and SITE_HOST_SUFFIX %s refuse COMPAT_OBJECTS_HOST %s (%s)", (baseUrl, api, siteHostSuffix, objects) => {
    expect(() => parseCompatHosts({ api, objects }, { baseUrl, siteHostSuffix })).toThrow("COMPAT_OBJECTS_HOST");
  });

  test.each([".sites.example.com", ".a.sites.example.com"])("COMPAT_GCS_HOST sites.example.com would answer for the site hosts of %s, and is refused", (siteHostSuffix) => {
    const site = { baseUrl: "https://serve.example.com", siteHostSuffix };
    expect(() => parseCompatHosts({ api: "sites.example.com", objects: undefined }, site)).toThrow("SITE_HOST_SUFFIX");
    expect(() => parseCompatHosts({ api: "xsites.example.com", objects: undefined }, site)).not.toThrow();
    expect(() => parseCompatHosts({ api: `storage${siteHostSuffix}`, objects: undefined }, site)).not.toThrow();
  });

  test("distinct compat hosts beside the apex parse", () => {
    const site = { baseUrl: "https://serve.example.com", siteHostSuffix: ".sites.example.com" };
    expect(parseCompatHosts({ api: "storage.example.com", objects: "objects.example.net" }, site))
      .toEqual({ api: "storage.example.com", objects: "objects.example.net" });
    expect(parseCompatHosts({ api: undefined, objects: undefined }, site)).toEqual({ api: undefined, objects: undefined });
  });

  test("a site host stays a site host, and the compat host is not taken for one only because it is checked first", () => {
    const site = { baseUrl: "http://localhost:8788", suffix: ".localhost:8788" };
    const local = { api: "storage.localhost:8788", objects: "objects.localhost:8788" };
    expect(classifyCompatHost("0123456789abcdef.localhost:8788", local)).toBeNull();
    expect(isSiteHost("0123456789abcdef.localhost:8788", site)).toBe(true);
    expect(classifyCompatHost("localhost:8788", local)).toBeNull();
    expect(classifyCompatHost("storage.localhost:8788", local)).toEqual({ kind: "gcs-api" });
    expect(isSiteHost("storage.localhost:8788", site)).toBe(true);
  });
}
