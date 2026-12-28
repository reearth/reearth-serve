import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, protect, seedImageVersion, VERSION_ID } from "../../adapters/memory/fixture";
import { siteFixture } from "../../adapters/memory/site-fixture";
import { versionThumbKey } from "../asset/usecase/shared";
import { put } from "../../runtime/node/thumbnail-fixture";

type Fixture = Awaited<ReturnType<typeof siteFixture>>;

const write = (f: Fixture, text: string) =>
  put(f, versionThumbKey(ASSET_ID, VERSION_ID, "md.webp"), new TextEncoder().encode(text), "image/webp");

async function thumbnailed() {
  const f = await siteFixture({ role: "viewer" });
  seedImageVersion(f.versions);
  await write(f, "first");
  return f;
}

const get = (f: Fixture, id: string, headers: Record<string, string> = {}, form = "/_thumbs/md.webp") =>
  f.app.request(`/files/${id}${form}`, { headers });

describe.each([
  ["an asset URL", ASSET_ID, "public, max-age=0, must-revalidate"],
  ["a version URL", VERSION_ID, "public, max-age=31536000, immutable"],
])("at %s", (_, id, cacheControl) => {
  test.each(["/_thumbs/md.webp", "/photo.png?thumb=md", "/_thumbs/xs.webp?thumb=md"])("%s has a tag, and a matching one answers 304 without a body", async (form) => {
    const f = await thumbnailed();
    const find = vi.spyOn(f.versions, "findServed");
    const read = vi.spyOn(f.storage, "get");
    const head = vi.spyOn(f.storage, "head");
    const full = await get(f, id, {}, form);
    expect(find).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(head).not.toHaveBeenCalled();
    expect(full.status).toBe(200);
    expect(await full.text()).toBe("first");
    expect(full.headers.get("Cache-Control")).toBe(cacheControl);
    const etag = full.headers.get("ETag")!;
    expect(etag).toMatch(/^"[^"]+"$/);

    const headersOnly = await f.app.request(`/files/${id}${form}`, { method: "HEAD" });
    expect([headersOnly.status, await headersOnly.text()]).toEqual([200, ""]);
    expect(headersOnly.headers.get("Content-Length")).toBe("5");
    expect(Object.fromEntries(headersOnly.headers)).toEqual(Object.fromEntries(full.headers));

    const same = await get(f, id, { "If-None-Match": `"other", W/${etag}` }, form);
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    expect(same.headers.get("ETag")).toBe(etag);
    expect(same.headers.get("Cache-Control")).toBe(cacheControl);

    await write(f, "second");
    const changed = await get(f, id, { "If-None-Match": etag }, form);
    expect(changed.status).toBe(200);
    expect(await changed.text()).toBe("second");
  });
});

test("an overwrite is a new image at the asset URL, or none until it is generated", async () => {
  const f = await thumbnailed();
  const etag = (await get(f, ASSET_ID)).headers.get("ETag")!;
  f.versions.versions.set("v2", { ...f.versions.versions.get(VERSION_ID)!, id: "v2", version: 2 });
  expect((await get(f, ASSET_ID, { "If-None-Match": etag })).status).toBe(404);
  await put(f, versionThumbKey(ASSET_ID, "v2", "md.webp"), new TextEncoder().encode("replacement"), "image/webp");
  const res = await get(f, ASSET_ID, { "If-None-Match": etag });
  expect([res.status, await res.text()]).toEqual([200, "replacement"]);
});

test("a version URL revalidates while the upload's declared hash is still being checked", async () => {
  const f = await thumbnailed();
  const version = f.versions.versions.get(VERSION_ID)!;
  const cached = async () => (await get(f, VERSION_ID)).headers.get("Cache-Control");
  f.versions.versions.set(VERSION_ID, { ...version, sha256: "1".repeat(64), integrity: "pending" });
  expect(await cached()).toBe("public, max-age=0, must-revalidate");
  f.versions.versions.set(VERSION_ID, { ...version, sha256: "1".repeat(64), integrity: "verified" });
  expect(await cached()).toBe("public, max-age=31536000, immutable");
});

describe("access is checked before the tag", () => {
  test.each(["restricted", "password"] as const)("%s", async (access) => {
    const f = await thumbnailed();
    const etag = (await get(f, ASSET_ID)).headers.get("ETag")!;
    if (access === "password") await protect(f.metadata, ASSET_ID, "pw");
    else await f.metadata.setProtection(ASSET_ID, { access });
    const proof = access === "password" ? { Authorization: `Basic ${btoa("v:pw")}` } : f.auth;

    const refusal = await get(f, ASSET_ID, {}, "/photo.png");
    expect(refusal.status).toBe(401);
    const body = await refusal.text();
    for (const form of ["/photo.png?thumb=x", "/_thumbs/a.webp", "/_thumbs/md.webp?thumb="]) {
      const denied = await get(f, ASSET_ID, {}, form);
      expect([denied.status, await denied.text()]).toEqual([refusal.status, body]);
      expect(denied.headers.get("WWW-Authenticate")).toBe(refusal.headers.get("WWW-Authenticate"));
      const invalid = await get(f, ASSET_ID, proof, form);
      expect(invalid.status).toBe(400);
      if (access === "restricted") expect(invalid.headers.get("Cache-Control")).toBe("no-store");
    }
    const missing = await get(f, ASSET_ID, proof, "/photo.png?thumb=xs");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Cache-Control")).toContain(access === "password" ? "private" : "no-store");
    for (const id of [ASSET_ID, VERSION_ID]) {
      for (const tag of [etag, "*"]) {
        const refused = await get(f, id, { "If-None-Match": tag });
        expect(refused.status).toBe(401);
        expect(refused.headers.get("ETag")).toBeNull();
        expect((await get(f, id, { ...proof, "If-None-Match": tag })).status).toBe(304);
      }
    }
    expect((await get(f, ASSET_ID, proof)).headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
    expect((await get(f, VERSION_ID, proof)).headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
  });
});
