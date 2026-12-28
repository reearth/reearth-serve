/**
 * What an overwritten archive serves (ADR-005 Version Resolution): a version's
 * own files, on every URL form and access mode.
 */
import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, INDEX_HTML, protect, seedHosting, VERSION_ID } from "../../adapters/memory/fixture";
import { siteFixture, SUFFIX } from "../../adapters/memory/site-fixture";
import type { AssetVersion } from "../asset/model";
import { expectProblem } from "../errors.testing";
import { parseRedirects } from "../site/rules";
import { PINNED_CACHE_CONTROL } from "./caching";

const FIRST_ROOT = `assets/${ASSET_ID}`;
const VERSION_ROOT = `${FIRST_ROOT}/v/${VERSION_ID}`;
const NAMED = "harbor";

type Fixture = Awaited<ReturnType<typeof overwritten>>;

async function put(f: Pick<Fixture, "storage">, key: string, body: string) {
  await f.storage.put(key, new Response(body).body!, "text/plain", body.length);
}

const BEFORE = Date.UTC(2026, 10, 7);
const SINCE = Date.UTC(2026, 10, 8);

const manifest = (...paths: string[]) => paths.map((path) => JSON.stringify({ path, size: 1, contentType: "text/plain" }) + "\n").join("");

/** The seeded version replaced a first upload that also held `first-only.txt`. */
async function overwritten(version: Partial<AssetVersion> = {}) {
  const f = await siteFixture({ role: "viewer" });
  f.versions.versions.set(VERSION_ID, { ...f.versions.versions.get(VERSION_ID)!, createdAt: SINCE, ...version });
  f.metadata.assets.set(ASSET_ID, { ...f.metadata.assets.get(ASSET_ID)!, filename: "first.zip" });
  await put(f, `${FIRST_ROOT}/first.zip`, "first archive");
  await put(f, `${FIRST_ROOT}/files/first-only.txt`, "first");
  await put(f, `${FIRST_ROOT}/files/dir/index.html`, "first");
  await put(f, `${FIRST_ROOT}/files/404.html`, "first error page");
  await put(f, `${FIRST_ROOT}/_archive/_manifest.jsonl`, manifest("index.html", "first-only.txt"));
  await f.siteHosts.insert({
    hostname: `${NAMED}${SUFFIX}`, assetId: ASSET_ID, projectId: "p1", kind: "subdomain", createdAt: 0, createdBy: "u1",
    verifiedAt: null, verificationToken: null, certificateStatus: null, disabledAt: null, releasedAt: null, previews: true,
  });
  return f;
}

const site = (label: string): [string, string] => [`https://${label}${SUFFIX}`, `${label}${SUFFIX}`];
const ORIGINS: [string, string?][] = [
  [`https://example.test/files/${ASSET_ID}`],
  [`https://example.test/files/${VERSION_ID}`],
  ...[ASSET_ID, VERSION_ID, NAMED, `v1--${NAMED}`, `latest--${NAMED}`].map(site),
];

function get(f: Fixture, [base, host]: [string, string?], path: string, headers: Record<string, string> = {}) {
  return f.app.request(`${base}/${path}`, { headers: { ...headers, ...(host && { Host: host }) } });
}

describe("a version", () => {
  test.each(ORIGINS)("%s serves the version's files only", async (...origin) => {
    const f = await overwritten();
    expect(await (await get(f, origin, "index.html")).text()).toBe(INDEX_HTML);
    for (const path of ["first-only.txt", "first.zip", "dir", "dir/"]) {
      const res = await get(f, origin, path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("first");
    }
  });

  test("a password viewer and a member read the version's files only", async () => {
    const password = await overwritten();
    await protect(password.metadata, ASSET_ID, "pw");
    const restricted = await overwritten();
    await restricted.metadata.setProtection(ASSET_ID, { access: "restricted" });
    for (const [f, headers] of [[password, { Authorization: `Basic ${btoa("v:pw")}` }], [restricted, restricted.auth]] as const) {
      for (const origin of ORIGINS.slice(0, 2)) {
        expect((await get(f, origin, "index.html", headers)).status).toBe(200);
        expect((await get(f, origin, "first-only.txt", headers)).status).toBe(404);
      }
    }
  });

  test.each(["pending", "extracting", "failed", undefined] as const)("whose status is %s lets nothing stand in", async (status) => {
    const f = await overwritten({ status });
    f.metadata.assets.get(ASSET_ID)!.hosting = { headers: [], redirects: parseRedirects("/old /index.html 301").rules, warnings: [] };
    for (const origin of ORIGINS) {
      expect((await get(f, origin, "first-only.txt")).status).toBe(404);
      expect((await get(f, origin, "old")).status).toBe(404);
    }
  });

  test("uploaded over another version lets neither the first upload nor that version stand in", async () => {
    const f = await overwritten();
    f.versions.versions.set("v2", { ...f.versions.versions.get(VERSION_ID)!, id: "v2", version: 2, status: "extracting" });
    for (const path of ["first-only.txt", "index.html"]) expect((await get(f, ORIGINS[0], path)).status).toBe(404);
    expect((await get(f, ORIGINS[1], "index.html")).status).toBe(200);
  });

  test("a single file that replaced an archive answers every path, without the archive's rules", async () => {
    const f = await overwritten({ type: undefined, status: undefined, filename: "data.txt", contentType: "text/plain" });
    f.metadata.assets.get(ASSET_ID)!.hosting = { headers: [], redirects: parseRedirects("/first-only.txt /x 301!").rules, warnings: [] };
    await put(f, `${VERSION_ROOT}/data.txt`, "data");
    expect(await (await get(f, ORIGINS[0], "first-only.txt")).text()).toBe("data");
  });

  test("the first upload's redirects stop with its files, and the version's own apply", async () => {
    const f = await overwritten();
    f.metadata.assets.get(ASSET_ID)!.hosting = { headers: [], redirects: parseRedirects("/old /index.html 301").rules, warnings: [] };
    expect((await get(f, ORIGINS[0], "old")).status).toBe(404);
    seedHosting(f.versions, { headers: [], redirects: parseRedirects("/new /index.html 302").rules, warnings: [] });
    expect((await get(f, ORIGINS[0], "new")).status).toBe(302);
  });

  test("the first upload is served again when the version is deleted", async () => {
    const f = await overwritten();
    f.versions.versions.delete(VERSION_ID);
    expect(await (await get(f, ORIGINS[0], "first-only.txt")).text()).toBe("first");
  });
});

describe.each(["pending", "extracting", "failed"] as const)("a version extracted under the asset's prefix, now %s", (status) => {
  test("still serves its files, revalidated on every URL", async () => {
    const f = await overwritten({ status, createdAt: BEFORE });
    for (const origin of ORIGINS) {
      const res = await get(f, origin, "first-only.txt");
      expect(await res.text()).toBe("first");
      expect(res.headers.get("Cache-Control")).not.toBe(PINNED_CACHE_CONTROL);
    }
  });

  test("still applies the asset's redirects, after its own", async () => {
    const f = await overwritten({ status, createdAt: BEFORE });
    f.metadata.assets.get(ASSET_ID)!.hosting = { headers: [], redirects: parseRedirects("/old /index.html 301").rules, warnings: [] };
    expect((await get(f, ORIGINS[0], "old")).status).toBe(301);
    seedHosting(f.versions, { headers: [], redirects: parseRedirects("/old /index.html 302").rules, warnings: [] });
    expect((await get(f, ORIGINS[0], "old")).status).toBe(302);
  });
});

test.each(["pending", "extracting", "failed"] as const)("an earlier %s archive over a single file serves only its own files", async (status) => {
  const f = await siteFixture();
  f.metadata.assets.set(ASSET_ID, {
    id: ASSET_ID, filename: "first.txt", contentType: "text/plain", size: 5, createdAt: 0, expiresAt: 0,
  });
  f.versions.versions.set(VERSION_ID, {
    id: VERSION_ID, assetId: ASSET_ID, version: 1, createdAt: BEFORE, status,
    type: "archive", filename: "data.tar.gz", archiveFormat: "tar.gz", contentType: "application/gzip", size: 3,
  });
  await put(f, `${FIRST_ROOT}/first.txt`, "first");
  await put(f, `${VERSION_ROOT}/data.tar.gz`, "tar");
  for (const origin of ORIGINS.slice(0, 2)) {
    expect(await (await get(f, origin, "data.tar.gz")).text()).toBe("tar");
    expect(await (await get(f, origin, "index.html")).text()).toBe(INDEX_HTML);
    for (const path of ["first.txt", "missing.txt"]) {
      expect((await get(f, origin, path)).status, path).toBe(404);
    }
  }
});

test.each(["ready", undefined] as const)("an earlier version whose status is %s lets nothing stand in", async (status) => {
  const f = await overwritten({ status, createdAt: BEFORE });
  for (const origin of ORIGINS) expect((await get(f, origin, "first-only.txt")).status).toBe(404);
});

describe("the file list", () => {
  const list = async (f: Fixture) => (await f.app.request(`/api/v1/assets/${ASSET_ID}/files`, { headers: f.auth })).text();

  test("names the version's files once it is ready", async () => {
    const f = await overwritten();
    await put(f, `${VERSION_ROOT}/_archive/_manifest.jsonl`, manifest("index.html"));
    expect(await list(f)).toBe(manifest("index.html"));
  });

  test.each([
    ["pending", "files_not_ready"], ["extracting", "files_not_ready"],
    ["failed", "files_not_readable"], ["ready", "files_not_readable"],
  ] as const)("reports the missing list for a version in state %s", async (status, code) => {
    const f = await overwritten({ status });
    const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/files`, { headers: f.auth });
    await expectProblem(res, 409, code);
  });

  test.each(["pending", "extracting", "failed"] as const)("checks only the first key for a legacy version in state %s", async status => {
    const f = await overwritten({ status, createdAt: BEFORE, archiveFormat: "tar" });
    const scan = vi.spyOn(f.storage, "list");
    const get = vi.spyOn(f.storage, "get");
    const head = vi.spyOn(f.storage, "head");
    const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/files?prefix=absent`, { headers: f.auth });
    await expectProblem(res, 409, status === "failed" ? "files_not_readable" : "files_not_ready");
    expect(scan.mock.calls).toEqual([[`${VERSION_ROOT}/files/`, { limit: 1 }]]);
    expect(get).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
  });

  test("an empty first page with a cursor cannot establish that the legacy version folder is empty", async () => {
    const f = await overwritten({ status: "extracting", createdAt: BEFORE, archiveFormat: "tar" });
    const scan = vi.spyOn(f.storage, "list").mockResolvedValueOnce({ keys: [], cursor: "next" });
    const get = vi.spyOn(f.storage, "get");
    const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/files`, { headers: f.auth });
    expect(res.status).toBe(409);
    await expectProblem(res, 409, "files_not_ready");
    expect(scan).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
  });

  test("an empty legacy version folder uses only the original manifest", async () => {
    const f = await overwritten({ status: "pending", createdAt: BEFORE, archiveFormat: "tar" });
    await f.storage.deleteMany((await f.storage.list(`${VERSION_ROOT}/files/`)).keys);
    await put(f, `${VERSION_ROOT}/_archive/_manifest.jsonl`, "");
    const get = vi.spyOn(f.storage, "get");
    expect(await list(f)).toBe(manifest("index.html", "first-only.txt"));
    expect(get.mock.calls).toEqual([[`${FIRST_ROOT}/_archive/_manifest.jsonl`]]);
  });

  test("names the single file that replaced an archive", async () => {
    const f = await overwritten({ type: undefined, status: undefined, filename: "data.txt", contentType: "text/plain", size: 4 });
    await put(f, `${VERSION_ROOT}/data.txt`, "data");
    expect(JSON.parse(await list(f))).toMatchObject({ path: "data.txt", size: 4, contentType: "text/plain" });
  });
});
