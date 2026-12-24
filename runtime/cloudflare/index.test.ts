import { afterEach, describe, expect, test, vi } from "vitest";
import worker from "./index";

vi.mock("../../adapters/cloudflare/container", () => ({
  ArchiveExtractorContainer: class {},
  ThumbnailContainer: class {},
  CloudflareContainerLauncher: class {},
}));
// Loads wasm codecs that only the Workers bundler resolves.
vi.mock("../../core/thumbnail/handler", () => ({ handleThumbnailQueue: async () => {} }));
vi.mock("virtual:react-router/server-build", () => ({}));

const oidc = { OIDC_ISSUER_URL: "https://idp.example.test/", OIDC_AUDIENCE: "serve" };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

describe("a Worker with an invalid directory setting", () => {
  afterEach(() => vi.restoreAllMocks());

  test.each([
    ["a blank old name", { ...oidc, ACCOUNTS_URL: "" }, "ACCOUNTS_URL"],
    ["a blank new name", { ...oidc, EXTERNAL_DIRECTORY_URL: " " }, "EXTERNAL_DIRECTORY_URL"],
    ["names with different origins",
      { ...oidc, EXTERNAL_DIRECTORY_URL: "https://a.test", ACCOUNTS_URL: "https://b.test" }, "different origins"],
    ["no audience", { OIDC_ISSUER_URL: oidc.OIDC_ISSUER_URL, EXTERNAL_DIRECTORY_URL: "https://a.test" }, "OIDC_AUDIENCE"],
    ["a required directory that is missing", { ...oidc, REQUIRE_EXTERNAL_DIRECTORY: "true" }, "REQUIRE_EXTERNAL_DIRECTORY"],
  ])("%s answers 500 on the API and file routes, and the log says why", async (_, settings, logged) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { BASE_URL: "https://api.example.test", ASSET_TTL_SECONDS: "3600", ...settings } as unknown as Env;
    for (const path of ["/api/v1/health", "/files/a1"]) {
      error.mockClear();
      const request = new Request(`https://api.example.test${path}`) as unknown as Parameters<typeof worker.fetch>[0];
      const res = await worker.fetch(request, env, ctx);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Server misconfigured" });
      expect(String(error.mock.calls[0]?.[0])).toContain(logged);
    }
  });
});
