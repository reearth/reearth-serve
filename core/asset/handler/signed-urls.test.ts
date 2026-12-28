import { expectProblem, withDetail } from "../../errors.testing";
/**
 * `POST /api/v1/assets/{id}/signed-urls` through the real app (ADR-014 §4
 * Mint): the check order, the response, and the route's CORS.
 */
import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, protect, SINGLE_FILE_ID, VERSION_ID } from "../../../adapters/memory/fixture";
import { siteFixture, token, type SiteFixtureOptions } from "../../../adapters/memory/site-fixture";
import { WebCryptoDeliveryTokenCodec } from "../../../adapters/webcrypto/delivery-token";
import { parseDeliveryTokenKeys, toUnixSeconds } from "../../access/token";
import { TenancyUnavailableError } from "../../tenancy/port";

const CODEC = new WebCryptoDeliveryTokenCodec(
  parseDeliveryTokenKeys(JSON.stringify({ active: "k1", keys: { k1: btoa("a".repeat(32)) } })),
);

type SignedUrl = { token: string; expiresAt: number; urlTemplate: string };

async function mintFixture(options: SiteFixtureOptions = {}) {
  const f = await siteFixture({ ...options, deps: { deliveryTokens: CODEC, ...options.deps } });
  await f.metadata.setProtection(ASSET_ID, { access: "restricted" });
  const mint = (id: string, body: unknown, headers: Record<string, string> = f.auth) =>
    f.app.request(`/api/v1/assets/${id}/signed-urls`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  return { ...f, mint };
}

describe("a member", () => {
  test.each(["viewer", "editor"] as const)("a %s mints a token that reads the asset", async (role) => {
    const { app, mint } = await mintFixture({ role });
    const before = Date.now();
    const res = await mint(ASSET_ID, { prefix: "/docs/", expiresIn: 600 });
    expect(res.status).toBe(200);
    const body = await res.json() as SignedUrl;
    expect(body.urlTemplate).toBe(`https://example.test/files/${ASSET_ID}/{path}?serve_token=${body.token}`);
    expect(body.expiresAt % 1000).toBe(0);
    expect(body.expiresAt).toBeGreaterThanOrEqual(toUnixSeconds(before) * 1000 + 600_000);
    expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
    const verified = await CODEC.verify(body.token, toUnixSeconds(Date.now()));
    expect(verified.ok && verified.claims).toMatchObject({ assetId: ASSET_ID, versionId: null, prefix: "docs/" });
    expect((await app.request(body.urlTemplate.replace("{path}", "docs/index.html"))).status).toBe(200);
  });

  test("expiresIn defaults to an hour", async () => {
    const { mint } = await mintFixture();
    const before = toUnixSeconds(Date.now());
    const body = await (await mint(SINGLE_FILE_ID, {})).json() as SignedUrl;
    expect(body.expiresAt / 1000).toBeGreaterThanOrEqual(before + 3600);
    expect(body.expiresAt / 1000).toBeLessThanOrEqual(toUnixSeconds(Date.now()) + 3600);
  });

  test("a body versionId or a version ID in the URL pins the token, and the template names the version", async () => {
    const { mint } = await mintFixture();
    for (const res of [await mint(ASSET_ID, { versionId: VERSION_ID }), await mint(VERSION_ID, {}), await mint(VERSION_ID, { versionId: VERSION_ID })]) {
      expect(res.status).toBe(200);
      const body = await res.json() as SignedUrl;
      expect(body.urlTemplate.startsWith(`https://example.test/files/${VERSION_ID}/{path}?serve_token=`)).toBe(true);
      const verified = await CODEC.verify(body.token, toUnixSeconds(Date.now()));
      expect(verified.ok && verified.claims.versionId).toBe(VERSION_ID);
    }
  });
});

describe("refusals, in the ADR's order", () => {
  test("no codec is 501 before the body or the caller is looked at", async () => {
    const { mint } = await mintFixture({ deps: { deliveryTokens: null } });
    await expectProblem(await mint(ASSET_ID, { expiresIn: 1 }, {}), 501, "delivery_tokens_unavailable");
  });

  test("an invalid body is 400 before the caller is looked at", async () => {
    const { mint } = await mintFixture();
    const stranger = { Authorization: `Bearer ${await token("stranger")}` };
    for (const body of [{ expiresIn: 59 }, { expiresIn: 604_801 }, { expiresIn: 60.5 }, { prefix: "tiles/../x" }, { prefix: "a\\b" }]) {
      await expectProblem(await mint(ASSET_ID, body, stranger), 400, "invalid_request", "prefix" in body ? "prefix" : "expiresIn");
    }
    expect((await mint(ASSET_ID, { expiresIn: 60 })).status).toBe(200);
    expect((await mint(ASSET_ID, { expiresIn: 604_800 })).status).toBe(200);
  });

  test("a non-JSON media type is refused even for a valid prefix", async () => {
    const { app, auth } = await mintFixture();
    const res = await app.request(`/api/v1/assets/${ASSET_ID}/signed-urls`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "text/plain" },
      body: JSON.stringify({ prefix: "tiles/" }),
    });
    await expectProblem(res, 415, "unsupported_media_type");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  test.each([
    ["application/json, text/plain", 415, "unsupported_media_type"],
    ["application/json,", 415, "unsupported_media_type"],
    ["application/json; charset=utf-8, text/plain", 400, "invalid_json"],
  ] as const)("an empty request with Content-Type %s returns %i", async (type, status, code) => {
    const { app, auth } = await mintFixture();
    const res = await app.request(`/api/v1/assets/${ASSET_ID}/signed-urls`, {
      method: "POST", headers: { ...auth, "Content-Type": type },
    });
    const body = await expectProblem(res, status, code);
    if (status === 415) expect(body).toHaveProperty("detail", "Send JSON with Content-Type: application/json.");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  test("broken JSON with the right media type is invalid_json", async () => {
    const { app, auth } = await mintFixture();
    const res = await app.request(`/api/v1/assets/${ASSET_ID}/signed-urls`, {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{",
    });
    await expectProblem(res, 400, "invalid_json");
  });

  test("no body at all mints with the defaults", async () => {
    const { app, auth } = await mintFixture();
    const res = await app.request(`/api/v1/assets/${ASSET_ID}/signed-urls`, { method: "POST", headers: auth });
    expect(res.status).toBe(200);
  });

  test("a caller without read_asset gets the 404 a missing asset gets", async () => {
    const { mint } = await mintFixture();
    const stranger = { Authorization: `Bearer ${await token("stranger")}` };
    for (const id of [ASSET_ID, "0000000000000000"]) {
      const res = await mint(id, {}, stranger);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(withDetail("Asset not found"));
    }
  });

  test.each([{}, { versionId: VERSION_ID }, { versionId: "ffffffffffffffff" }])("a password asset refuses a token for %j", async (body) => {
    const { mint, metadata } = await mintFixture();
    await protect(metadata, ASSET_ID, "correct-horse-battery");
    await expectProblem(await mint(ASSET_ID, body), 400, "asset_password_protected");
  });

  test("missing versions and versions of another asset return identical 404 responses", async () => {
    const { mint } = await mintFixture();
    const missing = await mint(SINGLE_FILE_ID, { versionId: "ffffffffffffffff" });
    const foreign = await mint(SINGLE_FILE_ID, { versionId: VERSION_ID });
    for (const res of [missing, foreign]) {
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      await expectProblem(res.clone(), 404, "version_not_found");
    }
    expect(await foreign.arrayBuffer()).toEqual(await missing.arrayBuffer());
  });

  test("the caller needs access before the server looks up the requested version", async () => {
    const { mint, versions } = await mintFixture();
    const find = vi.spyOn(versions, "find");
    const stranger = { Authorization: `Bearer ${await token("stranger")}` };
    const res = await mint(SINGLE_FILE_ID, { versionId: VERSION_ID }, stranger);
    await expectProblem(res, 404, "asset_not_found");
    expect(find).not.toHaveBeenCalled();
  });

  test("a different version of the same asset conflicts with the URL", async () => {
    const { mint, versions } = await mintFixture();
    const other = "ffffffffffffffff";
    versions.versions.set(other, { ...versions.versions.get(VERSION_ID)!, id: other, version: 2 });
    const res = await mint(VERSION_ID, { versionId: other });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    await expectProblem(res, 400, "invalid_request", "versionId");
  });
});

describe("CORS", () => {
  test("the preflight is answered before auth", async () => {
    const { app } = await mintFixture();
    const res = await app.request(`/api/v1/assets/${ASSET_ID}/signed-urls`, {
      method: "OPTIONS",
      headers: { Origin: "https://viewer.example.net", "Access-Control-Request-Method": "POST", Authorization: "Bearer junk" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toBe("POST");
    expect(res.headers.get("Access-Control-Allow-Headers")).toBe("authorization, content-type");
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });

  test("every answer carries it, the auth middleware's 401 included", async () => {
    const { mint } = await mintFixture();
    for (const [headers, status] of [
      [{ Authorization: "Bearer not-a-jwt" }, 401],
      [{ Authorization: `Bearer ${await token("stranger")}` }, 404],
      [undefined, 200],
    ] as const) {
      const res = await mint(ASSET_ID, {}, headers);
      expect(res.status).toBe(status);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
      expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
    }
  });

  test("a directory outage's 503 is readable cross-origin", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { mint } = await mintFixture({
      deps: { tenancy: { enter: async () => { throw new TenancyUnavailableError("down"); } } },
    });
    const res = await mint(ASSET_ID, {});
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
    vi.restoreAllMocks();
  });
});
