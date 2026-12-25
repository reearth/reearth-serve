import { describe, expect, test } from "vitest";
import { APP_JS, ASSET_ID, fixture, INDEX_HTML, seedEntry, SINGLE_FILE_ID } from "../../adapters/memory/fixture";

const SIZE = INDEX_HTML.length;
const read = async (range: string, path = "index.html") => {
  const { app, storage } = await fixture();
  await seedEntry(storage, "empty.txt", "", "text/plain");
  return app.request(`/files/${ASSET_ID}/${path}`, { headers: { Range: range } });
};

describe("Range on /files (RFC 9110 §14)", () => {
  test.each([
    ["bytes=-5", INDEX_HTML.slice(-5), `bytes ${SIZE - 5}-${SIZE - 1}/${SIZE}`],
    [`bytes=-${SIZE + 10}`, INDEX_HTML, `bytes 0-${SIZE - 1}/${SIZE}`],
    [`bytes=3-${SIZE + 10}`, INDEX_HTML.slice(3), `bytes 3-${SIZE - 1}/${SIZE}`],
    ["bytes=4-", INDEX_HTML.slice(4), `bytes 4-${SIZE - 1}/${SIZE}`],
  ])("%s is 206 with those bytes", async (range, body, contentRange) => {
    const res = await read(range);
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(contentRange);
    expect(res.headers.get("Content-Length")).toBe(String(body.length));
    expect(await res.text()).toBe(body);
  });

  test.each([`bytes=${SIZE}-`, `bytes=${SIZE + 5}-${SIZE + 9}`, "bytes=-0"])("%s is 416 naming the size", async (range) => {
    const res = await read(range);
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe(`bytes */${SIZE}`);
    expect(await res.text()).toBe("");
  });

  test.each(["bytes=0-0", "bytes=0-", "bytes=-1"])("%s on an empty file is 416", async (range) => {
    const res = await read(range, "empty.txt");
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */0");
  });

  test.each(["bytes=5-2", "items=0-4", "bytes=0-1,4-5", "bytes=x-4", "bytes=-"])("%s is ignored: 200 with the whole body", async (range) => {
    const res = await read(range);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Range")).toBeNull();
    expect(res.headers.get("Content-Length")).toBe(String(SIZE));
    expect(await res.text()).toBe(INDEX_HTML);
  });

  test("a gzip-stored entry of unknown original size ignores Range rather than send 206 without a Content-Range", async () => {
    const res = await read("bytes=0-4", "assets/app.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Range")).toBeNull();
    expect(await res.text()).toBe(APP_JS);
  });
});

describe("If-Range on /files (RFC 9110 §13.1.5)", () => {
  const PART = [206, `bytes 0-4/${SIZE}`, "5", INDEX_HTML.slice(0, 5)];
  const WHOLE = [200, null, String(SIZE), INDEX_HTML];
  const outcome = async (res: Response) =>
    [res.status, res.headers.get("Content-Range"), res.headers.get("Content-Length"), await res.text()];
  const index = async () => {
    const { app, storage } = await fixture();
    const get = (headers: Record<string, string>, method = "GET", path = "index.html") =>
      app.request(`/files/${ASSET_ID}/${path}`, { method, headers });
    const etag = (await get({})).headers.get("ETag")!;
    return { get, etag, storage };
  };

  test("the current ETag gets the range", async () => {
    const { get, etag } = await index();
    expect(await outcome(await get({ Range: "bytes=0-4", "If-Range": etag }))).toEqual(PART);
    expect(await outcome(await get({ Range: "bytes=0-4", "If-Range": ` ${etag} ` }))).toEqual(PART);
    expect((await get({ Range: `bytes=${SIZE}-`, "If-Range": etag })).status).toBe(416);
  });

  test.each([
    ["an old ETag", () => '"0000"'],
    ["the current ETag marked weak", (etag: string) => `W/${etag}`],
    ["a list that holds the current ETag", (etag: string) => `"0000", ${etag}`],
    ["an asterisk", () => "*"],
    ["a date, as no Last-Modified is ever sent", () => new Date(Date.now() + 86_400_000).toUTCString()],
    ["an empty value", () => ""],
  ])("%s gets the whole file, wherever the range starts", async (_, value) => {
    const { get, etag } = await index();
    for (const range of ["bytes=0-4", "bytes=-5", `bytes=${SIZE}-`]) {
      expect(await outcome(await get({ Range: range, "If-Range": value(etag) }))).toEqual(WHOLE);
    }
  });

  test("HEAD answers with the status and headers of GET", async () => {
    const { get, etag } = await index();
    for (const [ifRange, want] of [[etag, PART], ['"0000"', WHOLE]] as const) {
      expect(await outcome(await get({ Range: "bytes=0-4", "If-Range": ifRange }, "HEAD"))).toEqual([...want.slice(0, 3), ""]);
    }
  });

  test("a file replaced after a client read part of it is sent whole", async () => {
    const { get, etag, storage } = await index();
    await seedEntry(storage, "index.html", "a new version", "text/html");
    const res = await get({ Range: "bytes=5-", "If-Range": etag });
    expect([res.status, await res.text()]).toEqual([200, "a new version"]);
  });

  test("a file replaced between the two reads of a range is asked for again, not mixed", async () => {
    const { get, storage } = await index();
    const read = storage.get.bind(storage);
    storage.get = async (key, range) => {
      if (!range && key.endsWith("/index.html")) {
        const first = await read(key);
        await seedEntry(storage, "index.html", "a new version", "text/html");
        storage.get = read;
        return first;
      }
      return read(key, range);
    };
    const res = await get({ Range: "bytes=0-4" });
    expect([res.status, res.headers.get("Retry-After"), res.headers.get("Cache-Control"), res.headers.get("ETag")]).toEqual([503, "1", "no-store", null]);
    expect(await res.json()).toEqual({ error: expect.any(String) });
    const again = await get({ Range: "bytes=0-4" });
    expect([again.status, await again.text()]).toEqual([206, "a new"]);
  });

  test("If-None-Match is answered before it, and without a Range it changes nothing", async () => {
    const { get, etag } = await index();
    expect((await get({ Range: "bytes=0-4", "If-Range": '"0000"', "If-None-Match": etag })).status).toBe(304);
    expect(await outcome(await get({ "If-Range": '"0000"' }))).toEqual(WHOLE);
  });

  test("on an empty file, only the current ETag gets 416", async () => {
    const { get, storage } = await index();
    await seedEntry(storage, "empty.txt", "", "text/plain");
    const etag = (await get({}, "GET", "empty.txt")).headers.get("ETag")!;
    expect((await get({ Range: "bytes=0-", "If-Range": etag }, "GET", "empty.txt")).status).toBe(416);
    expect((await get({ Range: "bytes=0-", "If-Range": '"0000"' }, "GET", "empty.txt")).status).toBe(200);
  });

  test("a single uploaded file follows the same rule", async () => {
    const { app } = await fixture();
    const get = (headers: Record<string, string>) => app.request(`/files/${SINGLE_FILE_ID}`, { headers });
    const whole = await get({});
    const [etag, bytes] = [whole.headers.get("ETag")!, await whole.arrayBuffer()];
    const part = await get({ Range: "bytes=1-3", "If-Range": etag });
    expect([part.status, await part.arrayBuffer()]).toEqual([206, bytes.slice(1, 4)]);
    const again = await get({ Range: "bytes=1-3", "If-Range": '"0000"' });
    expect([again.status, again.headers.get("Content-Range"), await again.arrayBuffer()]).toEqual([200, null, bytes]);
  });
});
