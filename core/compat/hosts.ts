import type { MiddlewareHandler } from "hono";
import { parseBucketName, parseCompatHost, type BucketName } from "./model";

export type CompatHostConfig = { api: string | undefined; objects: string | undefined; s3?: string | undefined };

export type CompatHost =
  | { kind: "gcs-api" }
  | { kind: "gcs-api-virtual-host" }
  | { kind: "s3-api" }
  | { kind: "s3-virtual-host" }
  | { kind: "objects-path-style" }
  | { kind: "objects-virtual-host"; bucket: BucketName }
  | { kind: "objects-no-bucket" };

function hostname(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

type NamedHost = { name: string; setting: string };

function checkApart(host: NamedHost, others: NamedHost[]): void {
  for (const other of others) {
    if (overlaps(hostname(host.name), hostname(other.name))) {
      throw new Error(`${host.setting} "${host.name}" overlaps the ${other.setting} host "${other.name}"`);
    }
  }
}

export function parseCompatHosts(
  env: CompatHostConfig,
  { baseUrl, siteHostSuffix }: { baseUrl: string; siteHostSuffix: string | undefined },
): CompatHostConfig {
  const s3 = parseCompatHost(env.s3, "COMPAT_S3_HOST");
  const cfg = { api: parseCompatHost(env.api), objects: parseCompatHost(env.objects, "COMPAT_OBJECTS_HOST"), ...(s3 && { s3 }) };
  const apex = new URL(baseUrl).host;
  if (classifyCompatHost(apex, { api: cfg.api, objects: undefined })) {
    throw new Error(`COMPAT_GCS_HOST "${cfg.api}" is the BASE_URL host "${apex}"`);
  }
  if (classifyCompatHost(apex, { api: undefined, objects: cfg.objects })) {
    throw new Error(`COMPAT_OBJECTS_HOST "${cfg.objects}" covers the BASE_URL host "${apex}"`);
  }
  if (classifyCompatHost(apex, { api: undefined, objects: undefined, s3 })) {
    throw new Error(`COMPAT_S3_HOST "${s3}" covers the BASE_URL host "${apex}"`);
  }
  if (cfg.api && cfg.objects && hostname(cfg.api) === hostname(cfg.objects)) {
    throw new Error(`COMPAT_GCS_HOST "${cfg.api}" is the same host as COMPAT_OBJECTS_HOST "${cfg.objects}"`);
  }
  const siteHost = siteHostSuffix?.trim() ? hostname(siteHostSuffix.trim().replace(/^\./, "")) : null;
  for (const [host, setting] of [[cfg.api, "COMPAT_GCS_HOST"], [s3, "COMPAT_S3_HOST"]]) {
    if (host && siteHost && `.${siteHost}`.endsWith(`.${hostname(host)}`)) {
      throw new Error(`${setting} "${host}" covers the SITE_HOST_SUFFIX host "${siteHost}"`);
    }
  }
  if (cfg.objects) {
    checkApart({ name: cfg.objects, setting: "COMPAT_OBJECTS_HOST" }, [
      { name: apex, setting: "BASE_URL" },
      ...(cfg.api ? [{ name: cfg.api, setting: "COMPAT_GCS_HOST" }] : []),
      ...(siteHost ? [{ name: siteHost, setting: "SITE_HOST_SUFFIX" }] : []),
    ]);
  }
  if (s3) {
    checkApart({ name: s3, setting: "COMPAT_S3_HOST" }, [
      ...(cfg.api ? [{ name: cfg.api, setting: "COMPAT_GCS_HOST" }] : []),
      ...(cfg.objects ? [{ name: cfg.objects, setting: "COMPAT_OBJECTS_HOST" }] : []),
    ]);
  }
  return cfg;
}

export function classifyCompatHost(host: string | null | undefined, cfg: CompatHostConfig): CompatHost | null {
  if (!host) return null;
  const name = hostname(host);
  const api = cfg.api && hostname(cfg.api);
  if (api && name === api) return { kind: "gcs-api" };
  const s3 = cfg.s3 && hostname(cfg.s3);
  if (s3 && name === s3) return { kind: "s3-api" };
  if (s3 && name.endsWith(`.${s3}`)) return { kind: "s3-virtual-host" };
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
    ["S3.example.com.:443", { ...cfg, s3: "s3.example.com" }, { kind: "s3-api" }],
    ["media.s3.example.com", { ...cfg, s3: "s3.example.com" }, { kind: "s3-virtual-host" }],
    ["xs3.example.com", { ...cfg, s3: "s3.example.com" }, null],
    ["s3.example.com", cfg, null],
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

  test.each<[string, "api" | "s3"]>([["COMPAT_GCS_HOST", "api"], ["COMPAT_S3_HOST", "s3"]])("%s may not answer for the site hosts", (setting, name) => {
    const parse = (host: string, siteHostSuffix: string) =>
      () => parseCompatHosts({ api: undefined, objects: undefined, [name]: host }, { baseUrl: "https://serve.example.com", siteHostSuffix });
    for (const suffix of [".sites.example.com", ".a.sites.example.com"]) {
      expect(parse("sites.example.com", suffix)).toThrow(`${setting} "sites.example.com" covers the SITE_HOST_SUFFIX host`);
      expect(parse("xsites.example.com", suffix)).not.toThrow();
      expect(parse(`storage${suffix}`, suffix)).not.toThrow();
    }
  });

  test.each<[string, CompatHostConfig]>([
    ["the BASE_URL host", { api: undefined, objects: undefined, s3: "example.com" }],
    ["over the BASE_URL host", { api: undefined, objects: undefined, s3: "com" }],
    ["the GCS host", { api: "storage.example.net", objects: undefined, s3: "storage.example.net:8443" }],
    ["under the GCS host", { api: "storage.example.net", objects: undefined, s3: "s3.storage.example.net" }],
    ["over the GCS host", { api: "storage.s3.example.net", objects: undefined, s3: "s3.example.net" }],
    ["the objects host", { api: undefined, objects: "objects.example.net", s3: "objects.example.net" }],
    ["under the objects host", { api: undefined, objects: "objects.example.net", s3: "s3.objects.example.net" }],
    ["a URL", { api: undefined, objects: undefined, s3: "https://s3.example.net" }],
  ])("COMPAT_S3_HOST as %s refuses to start", (_, hosts) => {
    expect(() => parseCompatHosts(hosts, { baseUrl: "https://example.com", siteHostSuffix: undefined })).toThrow("COMPAT_S3_HOST");
  });

  test("distinct compat hosts beside the apex parse", () => {
    const site = { baseUrl: "https://serve.example.com", siteHostSuffix: ".sites.example.com" };
    expect(parseCompatHosts({ api: "storage.example.com", objects: "objects.example.net" }, site))
      .toEqual({ api: "storage.example.com", objects: "objects.example.net" });
    expect(parseCompatHosts({ api: undefined, objects: undefined, s3: "s3.example.com" }, site).s3).toBe("s3.example.com");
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
