import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ASSET_ID, fixture, protect } from "../../adapters/memory/fixture";
import { buildNodeRuntime } from "../../runtime/node/deps";
import { createApp } from "../app";

const SHORT = "only-31-characters-long-secret!";
describe("SIGNING_SECRET", () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    vi.spyOn(console, "error").mockImplementation((...args) => { logged.push(args.join(" ")); });
  });
  afterEach(() => vi.restoreAllMocks());

  test("under 32 characters is not used, and the log says so once without the value", async () => {
    vi.resetModules();
    const { usableSigningSecret } = await import("./signing-secret");
    expect([usableSigningSecret(SHORT), usableSigningSecret(SHORT), usableSigningSecret(""), usableSigningSecret(undefined)]).toEqual([undefined, undefined, undefined, undefined]);
    expect(usableSigningSecret(`${SHORT}.`)).toBe(`${SHORT}.`);
    expect(SHORT).toHaveLength(31);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("SIGNING_SECRET is shorter than 32 characters");
    expect(logged[0]).not.toContain(SHORT);
  });

  test("one that is too short closes a protected asset and the GCS token endpoint like a missing one", async () => {
    const { deps } = buildNodeRuntime({ SIGNING_SECRET: SHORT, COMPAT_GCS_HOST: "storage.example.test" });
    const token = await createApp(deps).request("http://storage.example.test/token", {
      method: "POST", headers: { Host: "storage.example.test" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: "a.b.c" }),
    });
    expect(token.status).toBe(503);

    const { app, metadata } = await fixture({ signingSecret: deps.signingSecret });
    await protect(metadata, ASSET_ID, "a-password-of-a-site");
    expect((await app.request(`/files/${ASSET_ID}`)).status).toBe(503);
  });
});
