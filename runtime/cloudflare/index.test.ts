import * as cloudflare from "../../adapters/cloudflare/cloudflare-deps";
import { afterEach, describe, expect, test, vi } from "vitest";
import worker from "./index";

vi.mock("../../adapters/cloudflare/container", () => ({
  ArchiveExtractorContainer: class {},
  ThumbnailContainer: class {},
  CloudflareContainerLauncher: class {},
}));
vi.mock("../../core/cleanup/handler", () => ({ handleScheduled: async () => {} }));
// Loads wasm codecs that only the Workers bundler resolves.
vi.mock("../../core/thumbnail/handler", () => ({ handleThumbnailQueue: async () => {} }));
vi.mock("virtual:react-router/server-build", () => ({}));

const oidc = { OIDC_ISSUER_URL: "https://idp.example.test/", OIDC_AUDIENCE: "serve" };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

describe("a Worker with an invalid directory or service client setting", () => {
  afterEach(() => vi.restoreAllMocks());

  test.each([
    ["a blank old name", { ...oidc, ACCOUNTS_URL: "" }, "ACCOUNTS_URL"],
    ["a blank new name", { ...oidc, EXTERNAL_DIRECTORY_URL: " " }, "EXTERNAL_DIRECTORY_URL"],
    ["names with different origins",
      { ...oidc, EXTERNAL_DIRECTORY_URL: "https://a.test", ACCOUNTS_URL: "https://b.test" }, "different origins"],
    ["no audience", { OIDC_ISSUER_URL: oidc.OIDC_ISSUER_URL, EXTERNAL_DIRECTORY_URL: "https://a.test" }, "OIDC_AUDIENCE"],
    ["a service client without a role", { ...oidc, SERVICE_CLIENTS: '{"svc-a":{"sub":"s","workspaces":["ws1"]}}' }, "SERVICE_CLIENTS: client svc-a: role"],
    ["an invalid workspace id", { ...oidc, EXTERNAL_DIRECTORY_URL: "https://a.test", ADMITTED_WORKSPACES: "private-id,*" }, "ADMITTED_WORKSPACES"],
    ["a list without a directory", { ...oidc, ADMITTED_WORKSPACES: "private-id" }, "ADMITTED_WORKSPACES needs EXTERNAL_DIRECTORY_URL"],
    ["a required directory that is missing", { ...oidc, REQUIRE_EXTERNAL_DIRECTORY: "true" }, "REQUIRE_EXTERNAL_DIRECTORY"],
  ])("%s answers 500 on the API and file routes, and the log says why", async (_, settings, logged) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { BASE_URL: "https://api.example.test", ASSET_TTL_SECONDS: "3600", ...settings } as unknown as Env;
    for (const path of ["/api/v1/health", "/api/%761/health", "/%61pi/v1/health", "/files/a1", "/api/internal/jobs"]) {
      error.mockClear();
      const request = new Request(`https://api.example.test${path}`) as unknown as Parameters<typeof worker.fetch>[0];
      const res = await worker.fetch(request, env, ctx);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual(path.startsWith("/api/internal") || path.startsWith("/files")
        ? { error: "Server misconfigured" }
        : { title: "Internal Server Error", status: 500, code: "internal_error", detail: "Server misconfigured" });
      expect(String(error.mock.calls[0]?.[0])).toContain(logged);
      expect(String(error.mock.calls)).not.toContain("private-id");
    }
  });
});

describe("the cleanup trigger", () => {
  afterEach(() => vi.restoreAllMocks());

  const run = async (secret: string | undefined, cron = "*/10 * * * *") => {
    const lines = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const env = { BASE_URL: "https://api.example.test", ASSET_TTL_SECONDS: "3600", INTERNAL_API_SECRET: secret } as unknown as Env;
    await worker.scheduled({ cron } as ScheduledController, env, ctx);
    return lines.flatMap(({ mock }) => mock.calls.flat()).filter((line) => /secret|sss/i.test(String(line)));
  };

  test.each([["short", "s".repeat(31)], ["missing", undefined]])("says that a %s internal secret is too short, and no more", async (_, secret) => {
    expect(await run(secret)).toEqual(["INTERNAL_API_SECRET is shorter than 32 characters, so no extraction starts"]);
  });

  test("says nothing about one that is long enough", async () => {
    expect(await run("s".repeat(32))).toEqual([]);
  });

  test("leaves it to the cleanup trigger, not the one for events", async () => {
    expect(await run("s".repeat(31), "5-55/10 * * * *")).toEqual([]);
  });
});

test("a configuration failure on site and storage hosts keeps the host response", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const settings of [
      { SITE_HOST_SUFFIX: ".sites.example.org" },
      { COMPAT_GCS_HOST: "host.example.org" },
      { COMPAT_OBJECTS_HOST: "host.example.org" },
      { COMPAT_S3_HOST: "host.example.org" },
    ]) {
      const env = { BASE_URL: "https://api.example.test", REQUIRE_EXTERNAL_DIRECTORY: "true", ...settings } as unknown as Env;
      const request = new Request("https://host.example.org/api/v1/health") as unknown as Parameters<typeof worker.fetch>[0];
      const res = await worker.fetch(request, env, ctx);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Server misconfigured" });
    }
  } finally {
    log.mockRestore();
  }
});

describe("Worker failures before a response", () => {
  afterEach(() => vi.restoreAllMocks());

  const env = { BASE_URL: "https://api.example.test", ASSET_TTL_SECONDS: "3600" };
  const send = (settings: object, path: string, method = "GET") => worker.fetch(
    new Request(env.BASE_URL + path, { method }) as unknown as Parameters<typeof worker.fetch>[0],
    { ...env, ...settings } as Env, ctx,
  );

  test.each([true, false])("a malformed site suffix returns 500 with REQUIRE_EXTERNAL_DIRECTORY=%s", async (required) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const settings = {
      SITE_HOST_SUFFIX: "sites.example.org", SITE_REGISTRABLE_DOMAIN: "example.org",
      REQUIRE_EXTERNAL_DIRECTORY: String(required),
    };
    const res = await send(settings, "/api/v1/health");
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "internal_error", detail: "Server misconfigured" });
    expect(await (await send(settings, "/files/a")).json()).toEqual({ error: "Server misconfigured" });
    const head = await send(settings, "/api/v1/health", "HEAD");
    expect(head.headers.get("Content-Type")).toBe("application/problem+json");
    expect(head.body).toBeNull();
    expect(log).toHaveBeenCalled();
  });

  test("an app construction failure returns a configuration error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const build = cloudflare.buildDeps;
    vi.spyOn(cloudflare, "buildDeps").mockImplementationOnce((...args) => ({
      ...build(...args), siteHostSuffix: "sites.example.org",
    }));
    const res = await send({}, "/api/v1/health");
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "internal_error", detail: "Server misconfigured" });
  });

  test("a rejected dispatch gives the caller a fixed message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const build = cloudflare.buildDeps;
    vi.spyOn(cloudflare, "buildDeps").mockImplementation((...args) => {
      const deps = build(...args);
      deps.tenancy.enter = () => Promise.reject("private");
      return deps;
    });
    const res = await send({}, "/api/v1/me");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ status: 500, title: "Internal Server Error", code: "internal_error", detail: "Internal server error." });
    expect(await (await send({}, "/files/a")).json()).toEqual({ error: "Internal server error" });
    const head = await send({}, "/api/v1/me", "HEAD");
    expect(head.status).toBe(500);
    expect(head.headers.get("Content-Type")).toBe("application/problem+json");
    expect(head.body).toBeNull();
  });
});
