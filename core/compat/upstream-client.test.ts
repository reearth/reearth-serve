import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { headersOf, upstreamServer, type UpstreamServer } from "../../adapters/memory/upstream-fixture";
import { hexOf } from "./hash";
import type { Upstream, UpstreamObject } from "./upstream";
import { objectUrl } from "./upstream-client";

let server: UpstreamServer;
let old: Upstream;
let hasty: Upstream;

beforeAll(async () => {
  server = await upstreamServer();
  old = server.upstreams().find("old", "p1")!;
  hasty = server.upstreams({ timeouts: { answerMs: 300, idleMs: 300 } }).find("old", "p1")!;
});
afterEach(() => {
  server.be(null);
  server.objects.clear();
  server.requests.length = 0;
});
afterAll(() => server.close());

async function headed(key: string): Promise<UpstreamObject> {
  const head = await old.head(key);
  if (!head.ok || !head.value) throw new Error("no such object");
  return head.value;
}

async function textOf(key: string, object: UpstreamObject, span: { offset: number; length: number } | null = null, from = old): Promise<string> {
  const read = await from.read(key, object, span);
  if (!read.ok) throw new Error(read.reason);
  return new Response(read.value).text();
}

describe("a key becomes one path under the profile's bucket", () => {
  const profile = { origin: "https://store.example.test", bucket: "old" };

  test.each([
    ["a/b c.txt", "/old/a/b%20c.txt"],
    ["a//b", "/old/a//b"],
    ["100%/x?y#z", "/old/100%25/x%3Fy%23z"],
    ["日本.zip", "/old/%E6%97%A5%E6%9C%AC.zip"],
    ["a\\..\\b", "/old/a%5C..%5Cb"],
    ["%2e%2e/x", "/old/%252e%252e/x"],
    ["@evil.example/x", "/old/%40evil.example/x"],
  ])("%s", (key, path) => {
    expect(objectUrl(profile, key)).toBe(`https://store.example.test${path}`);
  });

  test.each(["../other/x", "a/../../other/x", "a/./b", "..", ".", "a/..", "", "a\0b", "a\ud800", "k".repeat(1025)])("%j has none, and is not asked for", async (key) => {
    expect(objectUrl(profile, key)).toBeNull();
    expect(await old.head(key)).toEqual({ ok: true, value: null });
    expect(server.requests).toEqual([]);
  });
});

describe("an honest store", () => {
  test("describes an object by the headers Serve knows, and nothing else", async () => {
    server.put("a/b.txt", "hello", { headers: { "x-amz-meta-app-id": "42", "Set-Cookie": "sid=1", "X-Other": "x" } });
    const object = await headed("a/b.txt");
    expect({ ...object, md5: hexOf(object.md5!) }).toEqual({
      size: 5, contentType: "text/plain", contentEncoding: null, etag: '"5d41402abc4b2a76b9719d911017c592"',
      modified: new Date("2025-01-02T03:04:05Z"), md5: "5d41402abc4b2a76b9719d911017c592", crc32c: null, userMeta: { "app-id": "42" },
    });
    expect(server.requests[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;/);
    expect(JSON.stringify(server.requests)).not.toContain("upstream-secret");
  });

  test("is read whole, in part, and empty", async () => {
    server.put("k", "0123456789");
    server.put("empty", "");
    const object = await headed("k");
    expect(await textOf("k", object)).toBe("0123456789");
    expect(await textOf("k", object, { offset: 3, length: 4 })).toBe("3456");
    expect(await textOf("empty", await headed("empty"))).toBe("");
  });

  test("a missing object is null", async () => {
    expect(await old.head("none")).toEqual({ ok: true, value: null });
  });

  test("an object stored as gzip arrives as it is stored", async () => {
    const stored = gzipSync("plain text");
    server.put("k", stored, { headers: { "Content-Encoding": "gzip" } });
    const object = await headed("k");
    expect(object).toMatchObject({ contentEncoding: "gzip", size: stored.length });
    const read = await old.read("k", object, null);
    expect(Buffer.from(await new Response((read as { value: ReadableStream }).value).arrayBuffer())).toEqual(stored);
  });

  test("bytes that changed since the head are not sent as the ones described", async () => {
    server.put("k", "first");
    const object = await headed("k");
    server.put("k", "other");
    expect(await old.read("k", object, null)).toEqual({ ok: false, reason: "changed", status: 412 });
  });
});

describe("which hash of the upstream is one", () => {
  const md5 = createHash("md5").update("x").digest();
  test.each<[string, Record<string, string>, boolean, number | null]>([
    ["a one-part ETag", {}, true, null],
    ["AES256 encryption", { "x-amz-server-side-encryption": "AES256" }, true, null],
    ["KMS encryption", { "x-amz-server-side-encryption": "aws:kms" }, false, null],
    ["a customer key", { "x-amz-server-side-encryption-customer-algorithm": "AES256" }, false, null],
    ["a multipart ETag", { ETag: `"${md5.toString("hex")}-3"` }, false, null],
    ["both GCS hashes", { ETag: '"CKih16GjycICEAE="', "x-goog-hash": `crc32c=AAAABQ==, md5=${md5.toString("base64")}` }, true, 5],
    ["a composed GCS object", { ETag: `"${md5.toString("hex")}"`, "x-goog-hash": "crc32c=AAAABQ==" }, false, 5],
    ["a hash that is none", { ETag: '"x"', "x-goog-hash": "crc32c=AA==,md5=zz" }, false, null],
  ])("%s", async (_, headers, hasMd5, crc32c) => {
    server.put("k", "x", { headers });
    const object = await headed("k");
    expect(object.md5 && Buffer.from(object.md5)).toEqual(hasMd5 ? md5 : null);
    expect(object.crc32c).toBe(crc32c);
  });
});

describe("a store that misbehaves", () => {
  const head = (over: Record<string, string | string[]>, status = 200) => () =>
    server.be((_, res) => void res.writeHead(status, { ...headersOf({ bytes: Buffer.from("hello") }), ...over }).end());

  test.each<[string, () => void, string]>([
    ["a redirect", head({ Location: "http://127.0.0.1:1/other" }, 302), "redirected"],
    ["a 307", head({ Location: "/old/other" }, 307), "redirected"],
    ["403", head({}, 403), "refused"],
    ["500", head({}, 500), "status"],
    ["204", head({}, 204), "status"],
    ["no ETag", () => server.be((_, res) => void res.writeHead(200, { "Content-Length": 5, "Last-Modified": new Date().toUTCString() }).end()), "malformed"],
    ["an ETag that is no quoted string", head({ ETag: "x\"y" }), "malformed"],
    ["no date", head({ "Last-Modified": "soon" }), "malformed"],
    ["9 KiB of metadata", head({ "x-amz-meta-a": "a".repeat(9 * 1024) }), "malformed"],
    ["headers over the parser's limit", head({ "x-big": "a".repeat(200 * 1024) }), "network"],
    ["a dropped connection", () => server.be((req) => void req.socket.destroy()), "network"],
  ])("%s fails the head", async (_, arrange, reason) => {
    arrange();
    expect(await old.head("k")).toMatchObject({ ok: false, reason });
    expect(server.requests).toHaveLength(1);
  });

  test("a head that is never answered times out", async () => {
    server.be(() => {});
    expect(await hasty.head("k")).toMatchObject({ ok: false, reason: "timeout" });
  });

  test("a content type that is none becomes bytes", async () => {
    server.put("k", "x", { headers: { "Content-Type": "text" } });
    expect((await headed("k")).contentType).toBe("application/octet-stream");
  });

  const object = () => {
    server.put("k", "hello");
    return headed("k");
  };
  const reply = (over: Record<string, string | number>, send: (res: import("node:http").ServerResponse) => void, status = 200) =>
    server.be((_, res) => {
      const { "Content-Length": __, ...headers } = headersOf({ bytes: Buffer.from("hello") });
      res.writeHead(status, { ...headers, ...over });
      send(res);
    });

  test.each<[string, Record<string, string | number>, number, string]>([
    ["another length", { "Content-Length": 4 }, 200, "malformed"],
    ["another ETag", { ETag: '"other"' }, 200, "changed"],
    ["a redirect", { Location: "/old/x" }, 301, "redirected"],
    ["a partial answer nobody asked for", {}, 206, "status"],
  ])("a read answered with %s is refused", async (_, headers, status, reason) => {
    const described = await object();
    reply(headers, (res) => void res.end("hell"), status);
    expect(await old.read("k", described, null)).toMatchObject({ ok: false, reason });
  });

  test("a range answered whole, or with another range, is refused", async () => {
    const described = await object();
    reply({}, (res) => void res.end("hello"));
    expect(await old.read("k", described, { offset: 1, length: 2 })).toMatchObject({ ok: false, reason: "status" });
    reply({ "Content-Range": "bytes 0-1/5" }, (res) => void res.end("he"), 206);
    expect(await old.read("k", described, { offset: 1, length: 2 })).toMatchObject({ ok: false, reason: "malformed" });
  });

  test("a body with no end is cut at the declared size and its connection closed", async () => {
    const described = await object();
    let closed!: () => void;
    const hungUp = new Promise<void>((resolve) => { closed = resolve; });
    reply({}, (res) => {
      const timer = setInterval(() => res.write("x".repeat(1024)), 1);
      res.on("close", () => {
        clearInterval(timer);
        closed();
      });
    });
    await expect(textOf("k", described)).rejects.toThrow(/longer than its declared 5/);
    await hungUp;
  });

  test("a body that ends early or stalls fails", async () => {
    const described = await object();
    reply({}, (res) => void res.end("hel"));
    await expect(textOf("k", described)).rejects.toThrow(/short of its declared/);
    reply({}, (res) => void res.write("hel"));
    await expect(textOf("k", described, null, hasty)).rejects.toThrow(/stopped sending/);
  });
});

test("a profile is found by its own project alone", () => {
  const upstreams = server.upstreams();
  expect(upstreams.find("old", "p1")?.name).toBe("old");
  expect(upstreams.find("old", "p2")).toBeNull();
  expect(upstreams.find("other", "p1")).toBeNull();
  expect(upstreams.find("constructor", "p1")).toBeNull();
});
