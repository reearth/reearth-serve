import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import {
  APP_JS, ASSET_ID, DOCS_HTML, fixture, INDEX_HTML, protect, seedEntry, seedImageVersion, seedNotFoundPage,
  SINGLE_FILE_ID, VERSION_ID,
} from "../../adapters/memory/fixture";
import { SITE_URLS, siteFixture, SUFFIX } from "../../adapters/memory/site-fixture";
import { writeZip } from "../../adapters/memory/zip";
import type { AssetMetadata } from "../asset/model";
import { legacyThumbKey, versionThumbKey } from "../asset/usecase/shared";
import { thumbnailFilename } from "../thumbnail/sizes";
import { DEFAULT_CACHE_CONTROL, ENTRY_CACHE_CONTROL, PINNED_CACHE_CONTROL } from "./caching";

// Delivery semantics that static-site hosting depends on (ADR-013): index
// file resolution, directory redirects, and the cache/ETag policy. Everything
// runs against the in-memory adapters seeded by adapters/memory/fixture.ts.

describe("index file resolution", () => {
  test("GET /files/:id serves the archive's index.html", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(await res.text()).toBe(INDEX_HTML);
  });

  test("a trailing slash resolves the directory's index.html", async () => {
    const { app } = await fixture();
    expect(await (await app.request(`/files/${ASSET_ID}/`)).text()).toBe(INDEX_HTML);
    expect(await (await app.request(`/files/${ASSET_ID}/docs/`)).text()).toBe(DOCS_HTML);
  });

  test("a directory without a trailing slash redirects to the slash form", async () => {
    const { app } = await fixture();
    const res = await app.request(`http://localhost/files/${ASSET_ID}/docs?x=1`);
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/docs/?x=1`);
  });

  test("the archive itself is still reachable by its filename", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}/site.zip`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
  });

  test("a missing entry is 404, not the index", async () => {
    const { app } = await fixture();
    expect((await app.request(`/files/${ASSET_ID}/nope.js`)).status).toBe(404);
    expect((await app.request(`/files/${ASSET_ID}/nope/`)).status).toBe(404);
  });

  test("GET /files/:id on a single-file asset serves the file", async () => {
    const { app, geojson } = await fixture();
    const bare = await app.request(`/files/${SINGLE_FILE_ID}`);
    expect(bare.status).toBe(200);
    expect(bare.headers.get("Content-Type")).toBe("application/geo+json");
    expect(await bare.text()).toBe(geojson);
    expect(await (await app.request(`/files/${SINGLE_FILE_ID}/data.geojson`)).text()).toBe(geojson);
  });

  test("HEAD returns headers and no body", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe(String(INDEX_HTML.length));
    expect(await res.text()).toBe("");
  });
});

describe("thumbnail routing", () => {
  test.each([
    ["_thumbs/a.webp", "custom"],
    ["_thumbs/xs.webp", "small"],
    ["index.html?thumb=x", INDEX_HTML],
    ["index.html", INDEX_HTML],
    ["site.zip?thumb=md", "PK\x03"],
  ])("an archive serves its own %s", async (path, expected) => {
    const { app, storage, versions } = await siteFixture();
    await seedEntry(storage, "_thumbs/a.webp", "custom", "image/webp");
    await seedEntry(storage, "_thumbs/xs.webp", "small", "image/webp");
    const find = vi.spyOn(versions, "findServed");
    const get = vi.spyOn(storage, "get");
    const head = vi.spyOn(storage, "head");
    for (const { base, headers } of [...SITE_URLS, { base: `/files/${VERSION_ID}`, headers: {} }]) {
      const res = await app.request(`${base}/${path}`, { headers });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(expected);
      expect(find).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(1);
      expect(head).not.toHaveBeenCalled();
      find.mockClear();
      get.mockClear();
    }
  });

  test("an unknown ID answers 404 for either size form", async () => {
    const { app } = await fixture();
    for (const path of ["photo.png?thumb=x", "_thumbs/a.webp"]) {
      const res = await app.request(`/files/0000000000000000/${path}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
  });
});

describe("cache policy", () => {
  test("HTML at an asset URL is revalidated on every load", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}/index.html`);
    expect(res.headers.get("Cache-Control")).toBe(ENTRY_CACHE_CONTROL);
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{32}"$/);
  });

  test("other files at an asset URL are cacheable but not immutable", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}/assets/app.js`, { headers: { "Accept-Encoding": "gzip" } });
    expect(res.headers.get("Cache-Control")).toBe(DEFAULT_CACHE_CONTROL);
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
    // Untouched stored bytes → strong tag.
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{32}"$/);
  });

  test("a version-pinned URL is immutable", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${VERSION_ID}/index.html`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(PINNED_CACHE_CONTROL);
  });

  test("the path form of a pinned URL is not marked noindex", async () => {
    // Only a site host serves the same page under two hostnames (ADR-013 B4);
    // /files/{versionId}/… is the API form and stays indexable.
    const { app } = await fixture();
    const res = await app.request(`/files/${VERSION_ID}/index.html`);
    expect(res.headers.get("X-Robots-Tag")).toBeNull();
  });

  test("decoding gzip on the fly yields a weak ETag and the plain body", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}/assets/app.js`, { headers: { "Accept-Encoding": "identity" } });
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(res.headers.get("ETag")).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(await res.text()).toBe(APP_JS);
  });

  test("If-None-Match with the current tag answers 304 without a body", async () => {
    const { app } = await fixture();
    const first = await app.request(`/files/${ASSET_ID}/index.html`);
    const etag = first.headers.get("ETag")!;
    const res = await app.request(`/files/${ASSET_ID}/index.html`, { headers: { "If-None-Match": etag } });
    expect(res.status).toBe(304);
    expect(res.headers.get("ETag")).toBe(etag);
    expect(res.headers.get("Cache-Control")).toBe(ENTRY_CACHE_CONTROL);
    expect(await res.text()).toBe("");
  });

  test("If-None-Match compares weakly across encodings", async () => {
    const { app } = await fixture();
    const strong = (await app.request(`/files/${ASSET_ID}/assets/app.js`, { headers: { "Accept-Encoding": "gzip" } })).headers.get("ETag")!;
    const res = await app.request(`/files/${ASSET_ID}/assets/app.js`, {
      headers: { "Accept-Encoding": "identity", "If-None-Match": strong },
    });
    expect(res.status).toBe(304);
  });

  test("a stale If-None-Match gets the full response", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}/index.html`, { headers: { "If-None-Match": '"0000"' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX_HTML);
  });

  test("range requests keep Accept-Ranges and the ETag", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}/index.html`, { headers: { Range: "bytes=0-4" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes 0-4/${INDEX_HTML.length}`);
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("ETag")).toBeTruthy();
    expect(await res.text()).toBe("<!doc");
  });
});

describe("a gzip-stored file extracted from an archive", () => {
  const TEXT = JSON.stringify(Array.from({ length: 5_000 }, (_, id) => ({ id })));
  const GZIP = new Uint8Array(gzipSync(TEXT));

  async function extracted(originalSize?: number) {
    const { app, storage } = await fixture();
    await storage.put(
      `assets/${ASSET_ID}/v/${VERSION_ID}/files/data.json`, new Blob([GZIP]).stream(), "application/json", GZIP.byteLength,
      { contentEncoding: "gzip", originalSize },
    );
    return (headers: Record<string, string>) =>
      app.request(`/files/${ASSET_ID}/data.json`, { headers: { "Accept-Encoding": "gzip", ...headers } });
  }

  test.each([
    ["bytes=0-9", 0, 10],
    ["bytes=40000-40999", 40_000, 1000],
    ["bytes=-7", TEXT.length - 7, 7],
    [`bytes=${TEXT.length - 1}-`, TEXT.length - 1, 1],
  ])("answers %s with that part of its content", async (range, offset, length) => {
    const res = await (await extracted(TEXT.length))({ Range: range });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes ${offset}-${offset + length - 1}/${TEXT.length}`);
    expect(res.headers.get("Content-Length")).toBe(String(length));
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(await res.text()).toBe(TEXT.slice(offset, offset + length));
  });

  test("answers a range past its end with 416 and its size", async () => {
    const res = await (await extracted(TEXT.length))({ Range: `bytes=${TEXT.length}-` });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe(`bytes */${TEXT.length}`);
  });

  test("says its length when it is decoded whole", async () => {
    const res = await (await extracted(TEXT.length))({ "Accept-Encoding": "identity" });
    expect([res.status, res.headers.get("Content-Length")]).toEqual([200, String(TEXT.length)]);
    expect(await res.text()).toBe(TEXT);
  });

  // Its decoded bytes have only a weak ETag, which `If-Range` cannot use (RFC 9110 §13.1.5).
  test("answers a range with If-Range whole, as stored for a client that takes gzip", async () => {
    const get = await extracted(TEXT.length);
    const etag = (await get({})).headers.get("ETag")!;
    for (const ifRange of [etag, `W/${etag}`, '"stale"']) {
      const stored = await get({ Range: "bytes=0-9", "If-Range": ifRange });
      expect([stored.status, stored.headers.get("Content-Encoding"), stored.headers.get("ETag")]).toEqual([200, "gzip", etag]);
      expect(new Uint8Array(await stored.arrayBuffer())).toEqual(GZIP);
      const decoded = await get({ Range: "bytes=0-9", "If-Range": ifRange, "Accept-Encoding": "identity" });
      expect([decoded.status, await decoded.text()]).toEqual([200, TEXT]);
    }
  });

  test("answers a range whole with 200 when its original size was not stored", async () => {
    const res = await (await extracted())({ Range: "bytes=0-9" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Range")).toBeNull();
    expect(res.headers.get("Content-Length")).toBeNull();
    expect(await res.text()).toBe(TEXT);
  });
});

describe("nosniff and the inline allowlist (ADR-013 A4)", () => {
  test("every /files response sends X-Content-Type-Options: nosniff", async () => {
    const { app, storage, metadata } = await fixture();
    await seedNotFoundPage(storage);
    const thumb = new TextEncoder().encode("RIFF");
    await storage.put(
      legacyThumbKey(SINGLE_FILE_ID, thumbnailFilename("md")),
      new ReadableStream({ start(c) { c.enqueue(thumb); c.close(); } }),
      "image/webp",
      thumb.byteLength,
    );
    const etag = (await app.request(`/files/${ASSET_ID}/index.html`)).headers.get("ETag")!;

    const open = [
      ["file", await app.request(`/files/${ASSET_ID}/index.html`), 200],
      ["range", await app.request(`/files/${ASSET_ID}/index.html`, { headers: { Range: "bytes=0-4" } }), 206],
      ["304", await app.request(`/files/${ASSET_ID}/index.html`, { headers: { "If-None-Match": etag } }), 304],
      ["thumbnail", await app.request(`/files/${SINGLE_FILE_ID}?thumb=md`), 200],
      ["missing thumbnail", await app.request(`/files/${SINGLE_FILE_ID}?thumb=sm`), 404],
      ["invalid thumbnail", await app.request(`/files/${SINGLE_FILE_ID}?thumb=huge`), 400],
      ["404 page", await app.request(`/files/${ASSET_ID}/nope.js`), 404],
      ["unknown asset", await app.request(`/files/0000000000000000/x`), 404],
      ["redirect", await app.request(`http://localhost/files/${ASSET_ID}/docs`), 301],
      ["preflight", await app.request(`/files/${ASSET_ID}`, { method: "OPTIONS" }), 204],
    ] as const;
    await protect(metadata, ASSET_ID, "correct-horse-battery");
    const wrong = { Authorization: `Basic ${btoa(":wrong-password")}`, "CF-Connecting-IP": "203.0.113.50" };
    for (let i = 0; i < 10; i++) await app.request(`/files/${ASSET_ID}`, { headers: wrong });
    const closed = [
      ["challenge", await app.request(`/files/${ASSET_ID}`), 401],
      ["password page", await app.request(`/files/${ASSET_ID}`, { headers: { Accept: "text/html" } }), 401],
      ["rate limited", await app.request(`/files/${ASSET_ID}`, { headers: wrong }), 429],
      ["form", await app.request(`/files/${ASSET_ID}/_serve/auth`, { method: "POST", body: "" }), 401],
    ] as const;
    const { app: noSecret, metadata: m2 } = await fixture({ signingSecret: undefined });
    await protect(m2, ASSET_ID, "correct-horse-battery");
    const failClosed = [["503", await noSecret.request(`/files/${ASSET_ID}`), 503]] as const;

    for (const [name, res, status] of [...open, ...closed, ...failClosed]) {
      expect(res.status, name).toBe(status);
      expect(res.headers.get("X-Content-Type-Options"), name).toBe("nosniff");
    }
  });

  test("on the apex, only listed types are inline; everything else downloads, sandboxed", async () => {
    const { app, storage } = await fixture();
    await seedEntry(storage, "notes.txt", "hi", "text/plain; charset=utf-8");
    await seedEntry(storage, "tile.png", "png", "IMAGE/PNG");
    await seedEntry(storage, "logo.svg", "<svg/>", "image/svg+xml");
    await seedEntry(storage, "doc.pdf", "%PDF", "application/pdf");
    await seedEntry(storage, "feed.xml", "<x/>", "application/xml");

    const inline = [`/files/${SINGLE_FILE_ID}/data.geojson`, `/files/${ASSET_ID}/notes.txt`, `/files/${ASSET_ID}/tile.png`];
    for (const path of inline) {
      const res = await app.request(path);
      expect(res.headers.get("Content-Disposition"), path).toMatch(/^inline; filename="/);
      expect(res.headers.get("Content-Security-Policy"), path).toBeNull();
    }
    const attached = ["index.html", "assets/app.js", "logo.svg", "doc.pdf", "feed.xml", "site.zip"];
    for (const name of attached) {
      const res = await app.request(`/files/${ASSET_ID}/${name}`);
      expect(res.headers.get("Content-Disposition"), name).toMatch(/^attachment; filename="/);
      expect(res.headers.get("Content-Security-Policy"), name).toBe("sandbox");
    }
    // The filename parameter is unchanged.
    expect((await app.request(`/files/${ASSET_ID}/index.html`)).headers.get("Content-Disposition"))
      .toBe('attachment; filename="index.html"');
  });

  test("the archive's 404 page downloads, sandboxed, on the apex", async () => {
    const { app, storage } = await fixture();
    await seedNotFoundPage(storage);
    const res = await app.request(`/files/${ASSET_ID}/nope.js`);
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment/);
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
  });

  test("a site host stays inline, so its HTML renders", async () => {
    const { app } = await siteFixture();
    const host = `${ASSET_ID}${SUFFIX}`;
    const res = await app.request(`http://${host}/`, { headers: { Host: host } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe('inline; filename="index.html"');
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

describe("X-Content-SHA256 (ADR-017 §2)", () => {
  const sha256Hex = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
  const toStream = (data: Uint8Array) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(data); c.close(); } });

  test("the version's original object carries its hash, exposed to CORS", async () => {
    const { app, versions } = await fixture();
    const expected = versions.versions.get(VERSION_ID)!.sha256;
    expect(expected).toBe(sha256Hex("PK\x03"));

    for (const path of [`/files/${ASSET_ID}/site.zip`, `/files/${VERSION_ID}/site.zip`]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("X-Content-SHA256"), path).toBe(expected);
      expect(res.headers.get("Access-Control-Expose-Headers"), path).toContain("X-Content-SHA256");
    }
    // A Range response is a slice of the same stored bytes.
    const ranged = await app.request(`/files/${ASSET_ID}/site.zip`, { headers: { Range: "bytes=0-1" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("X-Content-SHA256")).toBe(expected);
  });

  test("a thumbnail is checked on each use at the asset's URL, and kept for good at a version's", async () => {
    const { app, storage, versions } = await fixture();
    seedImageVersion(versions);
    const thumbnail = (bytes: string) =>
      storage.put(versionThumbKey(ASSET_ID, VERSION_ID, thumbnailFilename("md")), toStream(new TextEncoder().encode(bytes)), "image/webp", bytes.length);
    await thumbnail("RIFF");
    for (const path of ["_thumbs/md.webp", "photo.png?thumb=md"]) {
      const res = await app.request(`/files/${ASSET_ID}/${path}`);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
      expect((await app.request(`/files/${VERSION_ID}/${path}`)).headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");

      const known = { headers: { "If-None-Match": res.headers.get("ETag")! } };
      const same = await app.request(`/files/${ASSET_ID}/${path}`, known);
      expect([same.status, same.headers.get("Cache-Control"), await same.text()]).toEqual([304, "public, max-age=0, must-revalidate", ""]);
      await thumbnail("RIFF of a new image");
      const changed = await app.request(`/files/${ASSET_ID}/${path}`, known);
      expect([changed.status, await changed.text()]).toEqual([200, "RIFF of a new image"]);
      await thumbnail("RIFF");
    }
  });

  test("a thumbnail answers 412 when If-Match does not name its tag", async () => {
    const { app, storage, versions } = await fixture();
    seedImageVersion(versions);
    await storage.put(versionThumbKey(ASSET_ID, VERSION_ID, thumbnailFilename("md")), toStream(new TextEncoder().encode("RIFF")), "image/webp", 4);
    const get = (ifMatch?: string) => app.request(`/files/${ASSET_ID}?thumb=md`, { headers: { ...(ifMatch && { "If-Match": ifMatch }) } });
    const etag = (await get()).headers.get("ETag")!;
    const refused = await get('"other"');
    expect([refused.status, await refused.text(), refused.headers.get("Cache-Control")]).toEqual([412, "", "no-store"]);
    for (const holds of [etag, "*"]) expect((await get(holds)).status).toBe(200);
  });

  test("extracted entries, SPA/404 pages and thumbnails carry no hash", async () => {
    const { app, storage, metadata, geojson } = await fixture();
    await seedNotFoundPage(storage);
    metadata.assets.set(SINGLE_FILE_ID, { ...metadata.assets.get(SINGLE_FILE_ID)!, sha256: sha256Hex(geojson), integrity: "verified" });
    const thumb = new TextEncoder().encode("RIFF");
    await storage.put(legacyThumbKey(SINGLE_FILE_ID, thumbnailFilename("md")), toStream(thumb), "image/webp", thumb.byteLength);

    const responses = [
      ["index", await app.request(`/files/${ASSET_ID}/`), 200],
      ["entry", await app.request(`/files/${ASSET_ID}/assets/app.js`, { headers: { "Accept-Encoding": "gzip" } }), 200],
      ["404 page", await app.request(`/files/${ASSET_ID}/nope.js`), 404],
      ["thumbnail", await app.request(`/files/${SINGLE_FILE_ID}?thumb=md`), 200],
    ] as const;
    for (const [name, res, status] of responses) {
      expect(res.status, name).toBe(status);
      expect(res.headers.get("X-Content-SHA256"), name).toBeNull();
      expect(res.headers.get("Access-Control-Expose-Headers"), name).not.toContain("X-Content-SHA256");
    }
  });

  test("an asset stored before ADR-017 has no hash to send", async () => {
    const { app } = await fixture();
    const res = await app.request(`/files/${SINGLE_FILE_ID}/data.geojson`);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-SHA256")).toBeNull();
  });

  test("a single-file asset with no version row uses the asset's hash", async () => {
    const { app, metadata, geojson } = await fixture();
    const sha256 = sha256Hex(geojson);
    metadata.assets.set(SINGLE_FILE_ID, { ...metadata.assets.get(SINGLE_FILE_ID)!, sha256, integrity: "verified" });
    const res = await app.request(`/files/${SINGLE_FILE_ID}/data.geojson`);
    expect(res.headers.get("X-Content-SHA256")).toBe(sha256);
  });

  test("gzip-stored bytes carry the hash when passed through, not when decompressed", async () => {
    const { app, metadata, storage } = await fixture();
    const id = "aaaaaaaaaaaaaaaa";
    const gz = new Uint8Array(gzipSync(APP_JS));
    const { sha256 } = await storage.put(`assets/${id}/app.js`, toStream(gz), "text/javascript", gz.byteLength, { contentEncoding: "gzip" });
    metadata.assets.set(id, {
      id, filename: "app.js", contentType: "text/javascript", size: gz.byteLength, createdAt: 0, expiresAt: 0,
      contentEncoding: "gzip", sha256, integrity: "verified",
    });

    const passthrough = await app.request(`/files/${id}/app.js`, { headers: { "Accept-Encoding": "gzip" } });
    expect(passthrough.headers.get("Content-Encoding")).toBe("gzip");
    expect(passthrough.headers.get("X-Content-SHA256")).toBe(sha256);
    expect(sha256).toBe(sha256Hex(gz));

    const decoded = await app.request(`/files/${id}/app.js`, { headers: { "Accept-Encoding": "identity" } });
    expect(await decoded.text()).toBe(APP_JS);
    expect(decoded.headers.get("X-Content-SHA256")).toBeNull();
  });

  describe("an original whose bytes a client can still replace", () => {
    const ID = "bbbbbbbbbbbbbbbb";
    const KEY = `assets/${ID}/site.zip`;
    const body = "PK the bytes of the upload";

    async function upload(row: Partial<AssetMetadata>) {
      const f = await fixture();
      await f.storage.put(KEY, toStream(new TextEncoder().encode(body)), "application/zip", body.length);
      f.metadata.assets.set(ID, {
        id: ID, filename: "site.zip", contentType: "application/zip", size: body.length, createdAt: 0, expiresAt: 0,
        type: "archive", archiveFormat: "zip", status: "ready",
        sha256: sha256Hex(body), integrity: "verified", storeEtag: (await f.storage.head(KEY))!.etag, ...row,
      });
      const hashes = async () => Promise.all([{}, { method: "HEAD" }, { headers: { Range: "bytes=0-1" } }].map(async (init) => {
        const res = await f.app.request(`/files/${ID}/site.zip`, init);
        expect([200, 206]).toContain(res.status);
        return res.headers.get("X-Content-SHA256");
      }));
      const replace = (key = KEY) => f.storage.put(key, toStream(new TextEncoder().encode("PK other bytes")), "application/zip", 14);
      return { ...f, hashes, replace };
    }
    const all = (value: string | null) => [value, value, value];

    test("a verified hash is sent whole, on HEAD and on a Range", async () => {
      expect(await (await upload({})).hashes()).toEqual(all(sha256Hex(body)));
    });

    test("a declared hash nobody has checked is not sent", async () => {
      expect(await (await upload({ integrity: "pending" })).hashes()).toEqual(all(null));
    });

    test("the hash is not sent once the bytes are replaced", async () => {
      const f = await upload({});
      await f.replace();
      expect(await f.hashes()).toEqual(all(null));
    });

    test("a row that records no tag is served with its verified hash", async () => {
      expect(await (await upload({ storeEtag: undefined })).hashes()).toEqual(all(sha256Hex(body)));
    });

    test("a row that moved to a blob keeps its own tag and sends the hash", async () => {
      const blobKey = `blobs/w1/${sha256Hex(body)}/one`;
      const f = await upload({ blobKey, storeEtag: '"tag-of-a-multipart-upload-2"' });
      await f.storage.put(blobKey, toStream(new TextEncoder().encode(body)), "application/zip", body.length);
      await f.storage.delete(KEY);
      expect(await f.hashes()).toEqual(all(sha256Hex(body)));
      expect((await f.app.request(`/files/${ID}/site.zip`)).headers.get("ETag")).toContain("tag-of-a-multipart-upload-2");
    });

    test("If-Range is compared with the tag a row keeps when it moved to a blob, for the archive and for an entry read in place", async () => {
      const zip = writeZip([{ name: "tile.bin", data: new TextEncoder().encode("0123456789") }]);
      const [blobKey, etag] = [`blobs/w1/${sha256Hex(zip)}/one`, '"tag-of-a-multipart-upload-2"'];
      const f = await upload({ blobKey, storeEtag: etag, sha256: sha256Hex(zip), size: zip.byteLength, status: "pending" });
      await f.storage.put(blobKey, toStream(zip), "application/zip", zip.byteLength);
      await f.storage.delete(KEY);
      const copyTag = (await f.storage.head(blobKey))!.etag!;
      const read = async (path: string, ifRange: string) => {
        const res = await f.app.request(`/files/${ID}/${path}`, { headers: { Range: "bytes=2-3", "If-Range": ifRange } });
        return [res.status, res.headers.get("X-Content-SHA256"), new Uint8Array(await res.arrayBuffer())];
      };
      expect(await read("site.zip", etag)).toEqual([206, sha256Hex(zip), zip.slice(2, 4)]);
      expect(await read("site.zip", copyTag)).toEqual([200, sha256Hex(zip), zip]);

      const entryTag = (await f.app.request(`/files/${ID}/tile.bin`)).headers.get("ETag")!;
      expect(entryTag).toContain("tag-of-a-multipart-upload-2");
      expect(await read("tile.bin", entryTag)).toEqual([206, null, new TextEncoder().encode("23")]);
      expect(await read("tile.bin", copyTag)).toEqual([200, null, new TextEncoder().encode("0123456789")]);
    });

    test("beside an original stored by its hash, an extracted file answers a Range from its stored size and sends no hash", async () => {
      const blobKey = `blobs/w1/${sha256Hex(body)}/one`;
      const f = await upload({ blobKey, storeEtag: '"tag-of-the-upload"', fileCount: 1 });
      await f.storage.put(blobKey, toStream(new TextEncoder().encode(body)), "application/zip", body.length, { sha256: sha256Hex(body) });
      await f.storage.delete(KEY);
      const text = "extracted ".repeat(500);
      const gz = new Uint8Array(gzipSync(text));
      await f.storage.put(`assets/${ID}/files/data.json`, toStream(gz), "application/json", gz.byteLength, { contentEncoding: "gzip", originalSize: text.length });

      const part = await f.app.request(`/files/${ID}/data.json`, { headers: { Range: "bytes=4000-4009", "Accept-Encoding": "gzip" } });
      expect([part.status, part.headers.get("Content-Range")]).toEqual([206, `bytes 4000-4009/${text.length}`]);
      expect(await part.text()).toBe(text.slice(4000, 4010));
      const whole = await f.app.request(`/files/${ID}/data.json`, { headers: { "Accept-Encoding": "gzip" } });
      expect(new Uint8Array(await whole.arrayBuffer())).toEqual(gz);
      for (const res of [part, whole]) expect(res.headers.get("X-Content-SHA256")).toBeNull();
      expect(await f.hashes()).toEqual(all(sha256Hex(body)));
    });

    test("a Range whose second read finds other bytes is refused, and sends no hash", async () => {
      const f = await upload({ size: 1 });
      const get = f.storage.get.bind(f.storage);
      vi.spyOn(f.storage, "get").mockImplementation(async (key, range) => {
        if (range?.length === 2) await f.replace();
        return get(key, range);
      });
      const res = await f.app.request(`/files/${ID}/site.zip`, { headers: { Range: "bytes=0-1" } });
      expect(res.status).toBe(503);
      expect(res.headers.get("X-Content-SHA256")).toBeNull();
    });
  });
});
