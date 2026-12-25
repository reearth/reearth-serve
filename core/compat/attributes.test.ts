import { describe, expect, test } from "vitest";
import { accessToken, bearer, keyFor, onApi } from "../../adapters/memory/gcs-fixture";
import { s3Fixture } from "../../adapters/memory/s3-fixture";
import type { ObjectKey } from "./model";

type Attributes = { contentEncoding?: string; metadata?: Record<string, string> };
type Fixture = Awaited<ReturnType<typeof written>>;
type Route = (f: Fixture, a: Attributes) => Response | Promise<Response>;

async function written() {
  const f = await s3Fixture();
  const auth = bearer(await accessToken(f, await keyFor(f, "editor")));
  expect((await f.send("PUT", "/media/source", { body: "body" })).status).toBe(200);
  return { ...f, auth };
}

const json = (f: Fixture, path: string, body: unknown) =>
  onApi(f, path, { method: "POST", headers: { ...f.auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });

const headersOf = (prefix: string, { contentEncoding, metadata = {} }: Attributes): Record<string, string> => ({
  ...(contentEncoding !== undefined && { "Content-Encoding": contentEncoding }),
  ...Object.fromEntries(Object.entries(metadata).map(([name, value]) => [`${prefix}${name}`, value])),
});

/** Every request that stores an object's attributes, writing the key `made`. */
const JSON_ROUTES: Record<string, Route> = {
  "objects.copy": (f, a) => json(f, "/storage/v1/b/media/o/source/copyTo/b/media/o/made", a),
  "objects.rewrite": (f, a) => json(f, "/storage/v1/b/media/o/source/rewriteTo/b/media/o/made", a),
  "a multipart upload": (f, a) => onApi(f, "/upload/storage/v1/b/media/o?uploadType=multipart", {
    method: "POST", headers: { ...f.auth, "Content-Type": "multipart/related; boundary=b" },
    body: `--b\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ name: "made", ...a })}\r\n--b\r\nContent-Type: text/plain\r\n\r\nbody\r\n--b--`,
  }),
  "the start of a resumable upload": (f, a) => json(f, "/upload/storage/v1/b/media/o?uploadType=resumable", { name: "made", ...a }),
};
const HEADER_ROUTES: Record<string, Route> = {
  "an XML write": (f, a) => onApi(f, "/media/made", { method: "PUT", headers: { ...f.auth, "Content-Length": "4", ...headersOf("x-goog-meta-", a) }, body: "body" }),
  PutObject: (f, a) => f.send("PUT", "/media/made", { headers: headersOf("x-amz-meta-", a), body: "body" }),
  CopyObject: (f, a) => f.send("PUT", "/media/made", { headers: { "x-amz-copy-source": "media/source", "x-amz-metadata-directive": "REPLACE", ...headersOf("x-amz-meta-", a) } }),
  CreateMultipartUpload: (f, a) => f.send("POST", "/media/made?uploads=", { headers: headersOf("x-amz-meta-", a) }),
};
const ROUTES = { ...JSON_ROUTES, ...HEADER_ROUTES };

const TOO_LONG: Attributes = { metadata: { a: "z".repeat(8 * 1024) } };
const TOO_MANY: Attributes = { metadata: Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`k${i}`, ""])) };
const FITS: Attributes = { contentEncoding: "br, zstd", metadata: { a: "z".repeat(8 * 1024 - 33) } };

async function refused(route: Route, attributes: Attributes) {
  const f = await written();
  const res = await route(f, attributes);
  expect([res.status, await f.compat.findBinding("media" as never, "made" as ObjectKey), f.compat.uploads.size]).toEqual([400, null, 0]);
}

describe("what a read could not send on is not stored", () => {
  test.each(Object.keys(ROUTES))("%s refuses metadata over 8 KiB, and takes what just fits", async (name) => {
    await refused(ROUTES[name], TOO_LONG);
    await refused(ROUTES[name], TOO_MANY);
    const f = await written();
    expect((await ROUTES[name](f, FITS)).status).toBe(200);
  });

  test.each(Object.keys(ROUTES))("%s refuses an encoding that is none", async (name) => {
    for (const contentEncoding of ["br;q=1", "x".repeat(65)]) await refused(ROUTES[name], { contentEncoding });
  });

  test.each(Object.keys(JSON_ROUTES))("%s refuses what would break a header", async (name) => {
    const unsendable: Attributes[] = [
      { contentEncoding: "br\r\nX-Evil: 1" }, { contentEncoding: "日本" },
      { metadata: { a: "x\r\nSet-Cookie: a=b" } }, { metadata: { a: "\0" } }, { metadata: { "": "x" } }, { metadata: { "a\nb": "x" } },
    ];
    for (const attributes of unsendable) await refused(JSON_ROUTES[name], attributes);
  });

  test("the encoding a media upload names in its query is checked too", async () => {
    const f = await written();
    const upload = (encoding: string) => onApi(f, `/upload/storage/v1/b/media/o?uploadType=media&name=made&contentEncoding=${encodeURIComponent(encoding)}`, {
      method: "POST", headers: { ...f.auth, "Content-Length": "4" }, body: "body",
    });
    expect((await upload("br\r\nX-Evil: 1")).status).toBe(400);
    expect((await upload("br")).status).toBe(200);
  });
});
