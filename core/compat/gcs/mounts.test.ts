import { gzipSync } from "node:zlib";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { WebCryptoDeliveryTokenCodec } from "../../../adapters/webcrypto/delivery-token";
import { protect } from "../../../adapters/memory/fixture";
import { accessToken, API, bearer, compatFixture, keyFor, onApi, signedUrl, type Fixture } from "../../../adapters/memory/gcs-fixture";
import { deflated, MOUNT, stored } from "../../../adapters/memory/mount-fixture";
import { writeZip } from "../../../adapters/memory/zip";
import { MAX_DECODED_BEFORE_RANGE } from "../../file/handler";
import { parseDeliveryTokenKeys, toUnixSeconds, type AssetPath, type UnixSeconds } from "../../access/token";
import type { AssetAccess } from "../../asset/model";
import type { BucketName, FolderKey } from "../model";

const F = "assets/ab/cdef/";
const DATA = JSON.stringify({ type: "FeatureCollection", features: Array.from({ length: 50 }, (_, i) => ({ i })) });
const ZIP = writeZip([
  stored("site/plain.txt", "0123456789"), deflated("site/data.geojson", DATA), stored("site/page.html", "<b>x</b>"),
  { ...stored("site/locked.txt", "x"), flags: 1 }, { ...stored("site/lzma.txt", "x"), method: 14 },
]);
const CODEC = new WebCryptoDeliveryTokenCodec(parseDeliveryTokenKeys(JSON.stringify({ active: "k1", keys: { k1: btoa("a".repeat(32)) } })));

async function mounted(archive = `${F}site.zip`, bytes: Uint8Array = ZIP) {
  const f = await compatFixture({ deliveryTokens: CODEC });
  await f.compat.insertBucket({ name: "cms" as BucketName, projectId: "p1", mount: MOUNT, createdAt: 0, defaultObjectAccess: "public", upstream: null });
  const auth = bearer(await accessToken(f, await keyFor(f, "editor", "cms")));
  const put = (key: string, body: Uint8Array | string, headers: Record<string, string> = {}) => onApi(f, `/cms/${key}`, {
    method: "PUT", headers: { ...auth, "Content-Type": "application/zip", "Content-Length": String(new Blob([body as BlobPart]).size), ...headers }, body: body as BodyInit,
  });
  expect((await put(archive, bytes)).status).toBe(200);
  const [binding] = await f.compat.findBindings("cms" as BucketName, [F as FolderKey]);
  const xml = (key: string, headers: Record<string, string> = {}, method = "GET") => onApi(f, `/cms/${key}`, { method, headers: { ...auth, ...headers } });
  const json = (path: string, init: RequestInit = {}) => onApi(f, `/storage/v1/b/cms/${path}`, { ...init, headers: { ...auth, ...init.headers } });
  return { f, auth, id: binding.assetId, put, xml, json };
}

const ungzip = (res: Response) => new Response(res.body!.pipeThrough(new DecompressionStream("gzip"))).text();
const object = (key: string) => `o/${encodeURIComponent(key)}`;

describe("reading an entry over the GCS API", () => {
  test("answers its bytes with its size and the archive's generation, and no hash", async () => {
    const { xml, json } = await mounted();
    const res = await xml(`${F}site/plain.txt`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("0123456789");
    expect(res.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(res.headers.get("x-goog-hash")).toBeNull();
    const zip = await (await json(object(`${F}site.zip`))).json() as Record<string, string>;
    const entry = await (await json(object(`${F}site/plain.txt`))).json() as Record<string, string>;
    expect(entry).toMatchObject({ name: `${F}site/plain.txt`, size: "10", generation: zip.generation });
    expect(entry).not.toHaveProperty("md5Hash");
    expect(entry).not.toHaveProperty("crc32c");
    expect(res.headers.get("x-goog-generation")).toBe(zip.generation);
    expect((await xml(`${F}site/plain.txt?generation=${zip.generation}`)).status).toBe(200);
    expect((await xml(`${F}site/plain.txt?generation=1`)).status).toBe(404);
    expect(await (await json(`${object(`${F}site/plain.txt`)}?alt=media`)).text()).toBe("0123456789");
  });

  test("If-Range keeps the range of a stored entry under the tag it was sent with, and of nothing else", async () => {
    const { xml } = await mounted();
    const plain = `${F}site/plain.txt`;
    const data = `${F}site/data.geojson`;
    const tagOf = async (key: string) => (await xml(key)).headers.get("ETag")!;
    const resumed = async (key: string, tag: string, range = "bytes=2-3") => {
      const res = await xml(key, { Range: range, "If-Range": tag });
      return [res.status, await res.text()];
    };
    expect(await resumed(plain, await tagOf(plain))).toEqual([206, "23"]);
    expect(await resumed(plain, '"0000"')).toEqual([200, "0123456789"]);
    expect(await resumed(plain, '"0000"', "bytes=99-")).toEqual([200, "0123456789"]);
    expect(await resumed(data, await tagOf(data))).toEqual([200, DATA]);
    expect(await resumed(data, await tagOf(data), `bytes=${DATA.length}-`)).toEqual([200, DATA]);
    expect((await xml(plain, { Range: "bytes=99-", "If-Range": await tagOf(plain) })).status).toBe(416);
  });

  test("If-Match is held to the strong tag of what is sent", async () => {
    const { xml } = await mounted();
    const plain = `${F}site/plain.txt`;
    const data = `${F}site/data.geojson`;
    const tag = async (key: string) => (await xml(key)).headers.get("ETag")!;
    const status = async (key: string, headers: Record<string, string>) => (await xml(key, headers)).status;
    expect(await status(plain, { "If-Match": await tag(plain) })).toBe(200);
    expect(await status(plain, { "If-Match": await tag(plain), Range: "bytes=2-3" })).toBe(206);
    expect(await status(plain, { "If-Match": "*" })).toBe(200);
    expect(await status(plain, { "If-Match": '"0000"', Range: "bytes=2-3" })).toBe(412);
    expect(await status(data, { "If-Match": await tag(data), Range: "bytes=2-3" })).toBe(206);
    expect(await status(data, { "If-Match": await tag(data), "Accept-Encoding": "gzip" })).toBe(412);
  });

  test("the strong tag of an entry names its decoded bytes, whole or in part, and the gzip form has the weak one", async () => {
    const { xml } = await mounted();
    const data = `${F}site/data.geojson`;
    const tagOf = async (headers: Record<string, string>) => (await xml(data, headers)).headers.get("ETag")!;
    const decoded = await tagOf({});
    expect(decoded).toMatch(/^"/);
    expect(await tagOf({ Range: "bytes=3-6" })).toBe(decoded);
    expect(await tagOf({ "Accept-Encoding": "gzip", Range: "bytes=3-6" })).toBe(decoded);
    expect(await tagOf({ "Accept-Encoding": "gzip" })).toBe(`W/${decoded}`);
    for (const headers of [{}, { "Accept-Encoding": "gzip" }] as Record<string, string>[]) expect((await xml(data, { ...headers, "If-None-Match": decoded })).status).toBe(304);
  });

  test("the strong tag of an object stored as gzip names its stored bytes, and the decoded form has the weak one", async () => {
    const { xml, put } = await mounted();
    expect((await put("plain.json", gzipSync(DATA), { "Content-Encoding": "gzip" })).status).toBe(200);
    const stored = (await xml("plain.json", { "Accept-Encoding": "gzip" })).headers.get("ETag")!;
    expect(stored).toMatch(/^"/);
    expect((await xml("plain.json")).headers.get("ETag")).toBe(`W/${stored}`);
  });

  test("HEAD answers the headers alone", async () => {
    const { xml } = await mounted();
    const res = await xml(`${F}site/plain.txt`, {}, "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("10");
    expect(await res.text()).toBe("");
  });

  test.each([["plain.txt", "0123456789"], ["data.geojson", DATA]])("ranges of %s come from the entry, however it is compressed", async (name, text) => {
    const { xml } = await mounted();
    for (const headers of [{}, { "Accept-Encoding": "gzip" }] as Record<string, string>[]) {
      const part = await xml(`${F}site/${name}`, { ...headers, Range: "bytes=3-6" });
      expect(part.status).toBe(206);
      expect(part.headers.get("Content-Range")).toBe(`bytes 3-6/${text.length}`);
      expect(await part.text()).toBe(text.slice(3, 7));
      expect(await (await xml(`${F}site/${name}`, { ...headers, Range: "bytes=-4" })).text()).toBe(text.slice(-4));
      const past = await xml(`${F}site/${name}`, { ...headers, Range: `bytes=${text.length}-` });
      expect(past.status).toBe(416);
      expect(past.headers.get("Content-Range")).toBe(`bytes */${text.length}`);
    }
  });

  test("a deflated entry goes out as gzip to a client that takes it, and whole otherwise", async () => {
    const { xml } = await mounted();
    const passed = await xml(`${F}site/data.geojson`, { "Accept-Encoding": "gzip" });
    expect(passed.headers.get("Content-Encoding")).toBe("gzip");
    expect(passed.headers.get("Vary")).toContain("Accept-Encoding");
    expect(await ungzip(passed)).toBe(DATA);
    const plain = await xml(`${F}site/data.geojson`);
    expect(plain.headers.get("Content-Encoding")).toBeNull();
    expect(plain.headers.get("Content-Length")).toBe(String(DATA.length));
    expect(await plain.text()).toBe(DATA);
  });

  test("If-None-Match answers 304 until the archive's next version", async () => {
    const { xml, put } = await mounted();
    const etag = (await xml(`${F}site/plain.txt`)).headers.get("ETag")!;
    expect((await xml(`${F}site/plain.txt`, { "If-None-Match": etag })).status).toBe(304);
    expect((await xml(`${F}site/data.geojson`, { "If-None-Match": etag })).status).toBe(200);
    await put(`${F}site.zip`, ZIP);
    expect((await xml(`${F}site/plain.txt`, { "If-None-Match": etag })).status).toBe(200);
  });

  test("an encrypted entry and one with another method answer 501, and any other name 404", async () => {
    const { xml } = await mounted();
    for (const name of ["locked.txt", "lzma.txt"]) expect((await xml(`${F}site/${name}`)).status).toBe(501);
    for (const name of ["site/none", "site", "site/", "SITE/plain.txt", ""]) expect((await xml(`${F}${name}`)).status).toBe(404);
  });

  test("a folder of a 7z lists the original alone and answers 404 inside", async () => {
    const { xml, json } = await mounted(`${F}site.7z`);
    expect((await xml(`${F}site.7z`)).status).toBe(200);
    expect((await xml(`${F}site/plain.txt`)).status).toBe(404);
    expect(await (await json(`o?prefix=${F}`)).json()).toMatchObject({ items: [{ name: `${F}site.7z` }] });
  });
});

describe("changing an entry over the GCS API", () => {
  test("a write answers 409 in both APIs, and so does the start of a resumable upload", async () => {
    const { f, put, auth } = await mounted();
    expect((await put(`${F}site/plain.txt`, "mine")).status).toBe(409);
    for (const type of ["media", "resumable"]) {
      const res = await onApi(f, `/upload/storage/v1/b/cms/o?uploadType=${type}&name=${encodeURIComponent(`${F}site/plain.txt`)}`, {
        method: "POST", headers: { ...auth, "Content-Type": type === "media" ? "text/plain" : "application/json", "Content-Length": "2" }, body: "{}",
      });
      expect(res.status, type).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: 409, errors: [{ reason: "conflict" }] } });
    }
    expect((await put(F, "")).status).toBe(409);
  });

  test("a delete answers 204 and keeps it", async () => {
    const { xml, json } = await mounted();
    expect((await json(object(`${F}site/plain.txt`), { method: "DELETE" })).status).toBe(204);
    expect((await xml(`${F}site/plain.txt`)).status).toBe(200);
  });

  test("its ACL reports the archive's, and every ACL write is refused and leaves the archive's mode", async () => {
    const { f, id, json } = await mounted();
    const acl = `${object(`${F}site/plain.txt`)}/acl`;
    const grant = { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entity: "allUsers", role: "READER" }) };
    for (const access of ["public", "restricted"] as const) {
      await f.metadata.setProtection(id, { access });
      expect((await (await json(acl)).json() as { items: unknown[] }).items).toHaveLength(access === "public" ? 1 : 0);
      expect((await json(`${acl}/allUsers`)).status).toBe(access === "public" ? 200 : 404);
      expect((await json(`${acl}/allUsers`, { method: "PUT", ...grant })).status).toBe(409);
      expect((await json(acl, { method: "POST", ...grant })).status).toBe(409);
      expect((await json(`${acl}/allUsers`, { method: "DELETE" })).status).toBe(409);
      expect((await f.metadata.find(id))?.access).toBe(access);
    }
  });
});

describe("an entry on the public objects host", () => {
  const HOST = "cms.objects.example.test";
  const at = (f: Fixture, key: string, init: RequestInit = {}) =>
    f.app.request(`https://${HOST}/${key}`, { ...init, headers: { Host: HOST, ...init.headers } });
  const answer = async (res: Response) => ({ status: res.status, body: await res.text(), headers: Object.fromEntries(res.headers) });
  const ENTRY = `${F}site/plain.txt`;
  const wrong = { Authorization: `Basic ${btoa("x:wrong")}` };

  test("of a public archive reads anonymously: whole, in part, as gzip, by HEAD and conditionally", async () => {
    const { f } = await mounted();
    const res = await at(f, ENTRY);
    expect(await res.text()).toBe("0123456789");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect([...res.headers.keys()].filter((name) => name.startsWith("x-goog-"))).toEqual([]);
    expect((await at(f, ENTRY, { headers: { "If-None-Match": res.headers.get("ETag")! } })).status).toBe(304);
    const part = await at(f, ENTRY, { headers: { Range: "bytes=2-3" } });
    expect([part.status, await part.text()]).toEqual([206, "23"]);
    const matched = async (tag: string) => (await at(f, ENTRY, { headers: { Range: "bytes=2-3", "If-Match": tag } })).status;
    expect([await matched(res.headers.get("ETag")!), await matched('"0000"')]).toEqual([206, 412]);
    const DATA_ENTRY = `${F}site/data.geojson`;
    for (const [key, tag, answer] of [
      [ENTRY, res.headers.get("ETag")!, [206, "23"]], [ENTRY, '"0000"', [200, "0123456789"]],
      [DATA_ENTRY, (await at(f, DATA_ENTRY)).headers.get("ETag")!, [200, DATA]],
    ] as const) {
      const resumed = await at(f, key, { headers: { Range: "bytes=2-3", "If-Range": tag } });
      expect([resumed.status, await resumed.text()]).toEqual(answer);
    }
    expect(await ungzip(await at(f, `${F}site/data.geojson`, { headers: { "Accept-Encoding": "gzip" } }))).toBe(DATA);
    const head = await at(f, ENTRY, { method: "HEAD" });
    expect([head.status, head.headers.get("Content-Length"), await head.text()]).toEqual([200, "10", ""]);
    expect((await at(f, `${F}site.zip`)).status).toBe(200);
    expect((await at(f, `${F}site/locked.txt`)).status).toBe(501);
    const pathStyle = await f.app.request(`https://objects.example.test/cms/${ENTRY}`, { headers: { Host: "objects.example.test" } });
    expect(await pathStyle.text()).toBe("0123456789");
  });

  test("of active content downloads in a sandbox", async () => {
    const { f } = await mounted();
    const res = await at(f, `${F}site/page.html`);
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="page.html"');
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
  });

  test("a name the archive does not hold answers the missing key's 404", async () => {
    const { f } = await mounted();
    const miss = await answer(await at(f, "assets/zz/zz/none"));
    expect(miss.status).toBe(404);
    for (const key of [F, `${F}site`, `${F}site/none`, `${F}other.txt`]) expect(await answer(await at(f, key))).toEqual(miss);
  });

  test.each<[AssetAccess, Record<string, string>[]]>([
    ["restricted", [{}, { Authorization: "Bearer nothing" }, wrong]],
    ["password", [{}, wrong, { Accept: "text/html" }]],
  ])("of a %s archive is as closed as the archive: the missing key's answer, for the same store reads and no storage read", async (mode, proofs) => {
    const { f, id } = await mounted();
    if (mode === "password") await protect(f.metadata, id, "pw");
    else await f.metadata.setProtection(id, { access: "restricted" });
    const stores = [
      vi.spyOn(f.compat, "findBucket"), vi.spyOn(f.compat, "findBinding"), vi.spyOn(f.compat, "findBindings"),
      vi.spyOn(f.metadata, "find"), vi.spyOn(f.metadata, "findProtection"), vi.spyOn(f.versions, "find"), vi.spyOn(f.versions, "findServed"),
    ];
    const storage = [vi.spyOn(f.storage, "get"), vi.spyOn(f.storage, "head")];
    const costOf = async (key: string, headers: Record<string, string>) => {
      for (const spy of [...stores, ...storage]) spy.mockClear();
      const res = await answer(await at(f, key, { headers }));
      expect(storage.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBe(0);
      return { res, reads: stores.reduce((n, spy) => n + spy.mock.calls.length, 0) };
    };
    for (const headers of proofs) {
      const miss = await costOf("assets/zz/zz/none", headers);
      expect(miss.res.status).toBe(404);
      for (const key of [`${F}site.zip`, ENTRY, `${F}site/none`, F]) expect(await costOf(key, headers), key).toEqual(miss);
    }
  });

  test("opens with the archive's own proofs: its password, and a delivery token that covers it", async () => {
    const { f, id } = await mounted();
    await protect(f.metadata, id, "pw");
    const basic = await at(f, ENTRY, { headers: { Authorization: `Basic ${btoa("x:pw")}` } });
    expect(await basic.text()).toBe("0123456789");
    expect(basic.headers.get("Cache-Control")).toMatch(/^private/);

    await f.metadata.setProtection(id, { access: "restricted" });
    const now = toUnixSeconds(Date.now());
    const sign = (assetId: string, prefix = "") =>
      CODEC.sign({ assetId, versionId: null, prefix: prefix as AssetPath, exp: (now + 600) as UnixSeconds }, now);
    for (const [key, text] of [[ENTRY, "0123456789"], [`${F}site/data.geojson`, DATA]]) {
      expect(await (await at(f, key, { headers: { "X-Serve-Token": await sign(id) } })).text()).toBe(text);
    }
    for (const token of [await sign(id, "elsewhere/"), await sign("another")]) {
      for (const key of [ENTRY, `${F}site.zip`]) expect((await at(f, key, { headers: { "X-Serve-Token": token } })).status).toBe(404);
    }
  });
});

describe("a range that starts far into a deflated entry", { timeout: 30_000 }, () => {
  const FAR = "0123456789".repeat(MAX_DECODED_BEFORE_RANGE / 10 + 100);
  const KEY = `${F}site/far.json`;
  const START = FAR.length - 10;
  const PART = [206, `bytes ${START}-${FAR.length - 1}/${FAR.length}`, "0123456789"];
  const WHOLE = [200, null, FAR];
  let f: Fixture;
  let auth: Record<string, string>;
  beforeAll(async () => {
    ({ f, auth } = await mounted(undefined, writeZip([deflated("site/far.json", FAR), stored("site/far.txt", FAR)])));
  }, 30_000);
  const answer = async (res: Response) => [res.status, res.headers.get("Content-Range"), await res.text()];
  const RANGES = [`bytes=${START}-`, "bytes=-10"];

  test.each(RANGES)("%s is the part for a service that sends its token", async (range) => {
    const headers = { ...auth, Range: range };
    expect(await answer(await onApi(f, `/cms/${KEY}`, { headers }))).toEqual(PART);
    expect(await answer(await onApi(f, `/storage/v1/b/cms/${object(KEY)}?alt=media`, { headers }))).toEqual(PART);
    expect(await answer(await onApi(f, `/download/storage/v1/b/cms/${object(KEY)}`, { headers }))).toEqual(PART);
  });

  test.each(RANGES)("%s is the whole entry on the public objects host and through a signed URL", async (range) => {
    const HOST = "cms.objects.example.test";
    expect(await answer(await f.app.request(`https://${HOST}/${KEY}`, { headers: { Host: HOST, ...auth, Range: range } }))).toEqual(WHOLE);
    const url = await signedUrl(await keyFor(f, "viewer", "cms"), { method: "GET", path: `/cms/${KEY}` });
    for (const extra of [{}, auth]) {
      expect(await answer(await onApi(f, url.slice(API.length), { headers: { ...extra, Range: range } }))).toEqual(WHOLE);
    }
  });

  test("into an entry stored as it is, it is the part for every reader", async () => {
    const key = `${F}site/far.txt`;
    const HOST = "cms.objects.example.test";
    const headers = { Range: `bytes=${START}-` };
    expect(await answer(await onApi(f, `/cms/${key}`, { headers: { ...auth, ...headers } }))).toEqual(PART);
    expect(await answer(await f.app.request(`https://${HOST}/${key}`, { headers: { Host: HOST, ...headers } }))).toEqual(PART);
    const url = await signedUrl(await keyFor(f, "viewer", "cms"), { method: "GET", path: `/cms/${key}` });
    expect(await answer(await onApi(f, url.slice(API.length), { headers }))).toEqual(PART);
  });

  test("the storage API answers no reader without a credential", async () => {
    for (const path of [`/cms/${KEY}`, `/storage/v1/b/cms/${object(KEY)}?alt=media`, `/download/storage/v1/b/cms/${object(KEY)}`]) {
      expect((await onApi(f, path, { headers: { Range: "bytes=-10" } })).status).toBe(401);
    }
  });
});
