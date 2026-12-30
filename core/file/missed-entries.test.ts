import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, fixture, protect, VERSION_ID } from "../../adapters/memory/fixture";
import { siteFixture } from "../../adapters/memory/site-fixture";
import { writeZip } from "../../adapters/memory/zip";
import type { OpenRefusal } from "../archive";
import { expectProblem } from "../errors.testing";
import { NO_ARCHIVE_SETTINGS, type ArchiveSettings } from "../asset/archive-settings";

const ROOT = `assets/${ASSET_ID}/v/${VERSION_ID}`;
const ORIGINAL = `${ROOT}/site.zip`;
const text = (s: string) => new TextEncoder().encode(s);
const ON: ArchiveSettings = { ...NO_ARCHIVE_SETTINGS, missedFromOriginal: true };

/** A finished extraction that stored only `stored`. */
async function extracted(archiveSettings: ArchiveSettings, stored: string[] = ["index.html"]) {
  const zip = writeZip([
    { name: "index.html", data: text("home, original") },
    { name: "tiles/0.bin", data: text("missed tile") },
    { name: "docs/index.html", data: text("missed docs") },
    { name: "secret.txt", data: text("x"), flags: 1 },
  ]);
  const f = await siteFixture({ deps: { archiveSettings } });
  const version = f.versions.versions.get(VERSION_ID)!;
  f.versions.versions.set(VERSION_ID, {
    ...version, filename: "site.zip", size: zip.byteLength, archiveFormat: "zip", status: "ready", fileCount: stored.length,
  });
  const put = (key: string, bytes: Uint8Array, type: string) =>
    f.storage.put(key, new Blob([bytes as BlobPart]).stream(), type, bytes.byteLength);
  await f.storage.deleteMany((await f.storage.list(`${ROOT}/`)).keys);
  await put(ORIGINAL, zip, "application/zip");
  let manifest = "";
  for (const path of stored) {
    await put(`${ROOT}/files/${path}`, text(`${path}, extracted`), "text/plain");
    manifest += `${JSON.stringify({ path, size: 1, contentType: "text/plain", hash: "md5:00" })}\n`;
  }
  await put(`${ROOT}/_archive/_manifest.jsonl`, text(manifest), "application/x-ndjson");
  const get = (path: string, headers?: Record<string, string>) => f.app.request(`/files/${ASSET_ID}/${path}`, { headers });
  const request = (query = "") => f.app.request(`/api/v1/assets/${ASSET_ID}/files${query}`, { headers: f.auth });
  const list = async (query = "") => {
    const res = await request(query);
    expect(res.status).toBe(200);
    return { body: await res.text(), manifest };
  };
  return { ...f, get, list, request };
}

const paths = (body: string) => body.split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { path: string }).path);

describe("an entry that a finished extraction left out", () => {
  test("is missing while the setting is off, and the original is not read", async () => {
    const f = await extracted(NO_ARCHIVE_SETTINGS);
    const get = vi.spyOn(f.storage, "get");
    expect((await f.get("tiles/0.bin")).status).toBe(404);
    expect(get.mock.calls.filter(([key]) => key === ORIGINAL)).toEqual([]);
    const { body, manifest } = await f.list();
    expect(body).toBe(manifest);
  });

  test("is read from the original while the setting is on", async () => {
    const f = await extracted(ON);
    const res = await f.get("tiles/0.bin");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("missed tile");
    const part = await f.get("tiles/0.bin", { Range: "bytes=0-5" });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("missed");
  });

  test("never answers for a file that was extracted", async () => {
    const f = await extracted(ON);
    expect(await (await f.get("index.html")).text()).toBe("index.html, extracted");
  });

  test("makes its folder answer like an extracted one", async () => {
    const f = await extracted(ON);
    expect(await (await f.get("docs/")).text()).toBe("missed docs");
    const res = await f.get("docs");
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/docs/`);
  });

  test("stays missing when the original does not hold it either, or cannot be opened", async () => {
    const f = await extracted(ON);
    expect((await f.get("nothing.bin")).status).toBe(404);
    const gone = await extracted(ON);
    await gone.storage.delete(ORIGINAL);
    expect((await gone.get("tiles/0.bin")).status).toBe(404);
    expect((await gone.get("index.html")).status).toBe(200);
  });

  test.each([
    "missing", "not-zip", "multi-disk", "encoded-original", "corrupt", "too-large", "ambiguous", "not-indexed",
  ] satisfies OpenRefusal[])("lists exactly the served paths when the original is refused (%s)", async reason => {
    const f = await extracted(ON);
    f.versions.versions.get(VERSION_ID)!.container = { index: "zip.index", directory: { offset: 0, size: 1 }, rootPrefix: "" };
    vi.spyOn(f.deps.archives, "load").mockResolvedValue({ ok: false, reason });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { body, manifest } = await f.list();
      expect(body).toBe(manifest);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`(${reason})`));
      for (const path of ["index.html", "tiles/0.bin", "docs/index.html", "secret.txt"]) {
        expect((await f.get(path)).status, path).toBe(paths(body).includes(path) ? 200 : 404);
      }
    } finally {
      warn.mockRestore();
    }
  });

  test.each(["unlistable", "open error", "listability error"])("cancels the unused manifest on %s", async state => {
    const f = await extracted(ON);
    const cancel = vi.fn();
    vi.spyOn(f.storage, "get").mockResolvedValueOnce({
      body: new ReadableStream({ cancel }), size: 1, contentType: "application/x-ndjson",
    });
    vi.spyOn(f.deps.archives, "load").mockImplementation(async (_, build) => {
      if (state === "open error") throw new Error("store unavailable");
      const result = await build();
      if (result.ok) result.view.listable = async () => {
        if (state === "listability error") throw new Error("store unavailable");
        return false;
      };
      return result;
    });
    const res = await f.request();
    expect(res.status).toBe(state === "unlistable" ? 409 : 500);
    if (state === "unlistable") {
      await expectProblem(res, 409, "files_not_readable");
      expect((await f.get("tiles/0.bin")).status).toBe(200);
    } else {
      await expectProblem(res, 500, "internal_error");
    }
    expect(cancel).toHaveBeenCalledOnce();
  });

  test.each(["extracting", "failed"] as const)("lists the in-place %s zip even with a published manifest", async status => {
    for (const settings of [NO_ARCHIVE_SETTINGS, ON]) {
      const f = await extracted(settings);
      const version = f.versions.versions.get(VERSION_ID)!;
      f.versions.versions.set(VERSION_ID, { ...version, status, fileCount: undefined });
      const get = vi.spyOn(f.storage, "get");
      expect(paths((await f.list()).body).sort()).toEqual(["docs/index.html", "index.html", "secret.txt", "tiles/0.bin"]);
      expect(paths((await f.list("?prefix=tiles/")).body)).toEqual(["tiles/0.bin"]);
      expect(get.mock.calls.some(([key]) => key.endsWith("_manifest.jsonl"))).toBe(false);
      expect(await (await f.get("tiles/0.bin")).text()).toBe("missed tile");
      const gone = await extracted(settings);
      gone.versions.versions.get(VERSION_ID)!.status = status;
      await gone.storage.delete(ORIGINAL);
      expect(paths((await gone.list()).body)).toEqual(["index.html"]);
    }
  });

  test("cancelling during the manifest leaves the original iterator unopened", async () => {
    const f = await extracted(ON);
    const entries = vi.fn(() => (async function* () {})());
    vi.spyOn(f.deps.archives, "load").mockImplementation(async (_, build) => {
      const result = await build();
      if (result.ok) result.view.entries = entries;
      return result;
    });
    const chunk = text('{"path":"index.html","size":1,"contentType":"text/html"}\n');
    const cancel = vi.fn();
    const body = new ReadableStream({ start(controller) { controller.enqueue(chunk); }, cancel });
    vi.spyOn(f.storage, "get").mockResolvedValueOnce({ body, size: 2 * chunk.length, contentType: "application/x-ndjson" });
    const reader = (await f.request()).body!.getReader();
    expect((await reader.read()).value).toEqual(chunk);
    const pending = reader.read();
    await reader.cancel();
    await pending;
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(entries).not.toHaveBeenCalled();
  });

  test.each([ON, NO_ARCHIVE_SETTINGS])("the manifest wins after a replacement with missed entries $missedFromOriginal", async settings => {
    const f = await siteFixture({ deps: { archiveSettings: settings } });
    f.versions.versions.delete(VERSION_ID);
    const root = `assets/${ASSET_ID}`;
    const key = `${root}/site.zip`;
    const put = (name: string, data: Uint8Array) => f.storage.put(name, new Response(new Uint8Array(data)).body!, "application/octet-stream", data.length);
    const zip = (name: string) => writeZip([{ name: "a.txt", data: text("zip") }, { name, data: text("new") }]);
    await put(key, zip("x.txt"));
    const asset = f.metadata.assets.get(ASSET_ID)!;
    Object.assign(asset, { size: zip("x.txt").length, createdAt: Date.now(), storeEtag: (await f.storage.head(key))!.etag, archiveFormat: "zip", status: "extracting", fileCount: undefined });
    const list = async () => paths(await (await f.app.request(`/api/v1/assets/${ASSET_ID}/files`, { headers: f.auth })).text());
    expect(await list()).toEqual(["a.txt", "x.txt"]);
    await put(`${root}/files/a.txt`, text("stored"));
    await put(`${root}/_archive/_manifest.jsonl`, text('{"path":"a.txt","size":6,"contentType":"text/plain"}\n'));
    await put(key, zip("b.txt"));
    Object.assign(asset, { status: "ready", fileCount: 1 });
    expect(await list()).toEqual(settings.missedFromOriginal ? ["a.txt", "b.txt"] : ["a.txt"]);
    const get = (path: string) => f.app.request(`/files/${ASSET_ID}/${path}`, { headers: f.auth });
    expect(await (await get("a.txt")).text()).toBe("stored");
    expect((await get("x.txt")).status).toBe(404);
    expect((await get("b.txt")).status).toBe(settings.missedFromOriginal ? 200 : 404);
  });

  test("is listed after the extracted files, once, and by prefix", async () => {
    const f = await extracted(ON, ["index.html", "secret.txt"]);
    const { body, manifest } = await f.list();
    expect(body.startsWith(manifest)).toBe(true);
    expect(paths(body)).toEqual(["index.html", "secret.txt", "docs/index.html", "tiles/0.bin"]);
    expect(paths((await f.list("?prefix=tiles/")).body)).toEqual(["tiles/0.bin"]);
    expect(paths((await f.list("?prefix=ind")).body)).toEqual(["index.html"]);
  });
});

describe("the access check comes before the original is read", () => {
  test("for a password", async () => {
    const f = await fixture({ archiveSettings: ON });
    const version = f.versions.versions.get(VERSION_ID)!;
    f.versions.versions.set(VERSION_ID, { ...version, archiveFormat: "zip", status: "ready", fileCount: 1 });
    await protect(f.metadata, ASSET_ID, "hunter2");
    const get = vi.spyOn(f.storage, "get");
    expect((await f.app.request(`/files/${ASSET_ID}/tiles/0.bin`)).status).toBe(401);
    expect(get).not.toHaveBeenCalled();
  });

  test("for a member-only asset and for a listing", async () => {
    const f = await extracted(ON);
    f.metadata.assets.set(ASSET_ID, { ...f.metadata.assets.get(ASSET_ID)!, access: "restricted" });
    const get = vi.spyOn(f.storage, "get");
    const file = await f.get("tiles/0.bin");
    expect([401, 403, 404]).toContain(file.status);
    const listing = await f.app.request(`/api/v1/assets/${ASSET_ID}/files`);
    expect([401, 403, 404]).toContain(listing.status);
    expect(get).not.toHaveBeenCalled();
  });
});
