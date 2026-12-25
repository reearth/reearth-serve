import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, test } from "vitest";
import { codeOf, S3, s3Fixture, type S3Fixture, type S3Request } from "../../../adapters/memory/s3-fixture";
import { accessToken, bearer, compatFixture, keyFor, onApi } from "../../../adapters/memory/gcs-fixture";
import { checksumOf } from "../checksum";
import { objectLayer } from "../layer";
import type { BucketName, ObjectKey, UploadId } from "../model";
import { OPEN_UPLOADS_PER_CREDENTIAL } from "../repository";

let f: S3Fixture;
beforeEach(async () => { f = await s3Fixture(); });

const md5 = (text: string) => createHash("md5").update(text).digest("hex");
const crc = (text: string) => checksumOf("crc32", new TextEncoder().encode(text)).value;
const code = async (method: string, path: string, opts: S3Request = {}) => codeOf(await f.send(method, path, opts));
const text = async (path: string, opts: S3Request = {}) => (await f.send("GET", path, opts)).text();
const put = async (key: string, body: S3Request["body"] = key, headers: Record<string, string> = {}) => {
  const res = await f.send("PUT", `/media/${key}`, { body, headers });
  if (res.status !== 200) throw new Error(await codeOf(res));
  return res.headers.get("ETag")!;
};
const all = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<${name}>(.*?)</${name}>`, "g"))].map((m) => m[1]);
async function isPublic(key: string): Promise<boolean> {
  const layer = objectLayer(f.deps, { kind: "service", id: "t", grant: { projectId: "p1", bucket: "media", role: "viewer" }, revokedAt: null });
  const grant = await layer.grant("media", key as ObjectKey);
  if (!grant.ok) throw new Error(grant.error.code);
  return grant.value.public;
}

describe("PutObject, GetObject and HeadObject", () => {
  test("round-trip bytes, type, encoding and metadata, with one ETag everywhere", async () => {
    const etag = await put("dir/a%20b.txt", "hello", { "Content-Type": "text/plain", "Content-Encoding": "aws-chunked,br", "x-amz-meta-Owner": "me" });
    expect(etag).toBe(`"${md5("hello")}"`);
    const got = await f.send("GET", "/media/dir/a%20b.txt");
    expect(await got.text()).toBe("hello");
    const head = await f.send("HEAD", "/media/dir/a%20b.txt");
    for (const { headers } of [got, head]) {
      expect(Object.fromEntries(headers)).toMatchObject({
        etag, "content-type": "text/plain", "content-encoding": "br", "x-amz-meta-owner": "me", "content-length": "5",
        "accept-ranges": "bytes", "x-content-type-options": "nosniff",
      });
      expect(headers.get("cache-control")).toContain("no-transform");
    }
    expect(all(await text("/media?list-type=2"), "ETag")).toEqual([etag.replaceAll('"', "&#34;")]);
  });

  test("an object written before the layer knew its MD5 has a tag no tool takes for one", async () => {
    await put("a");
    for (const row of f.compat.hashes.values()) row.record = { ...row.record, hashes: null };
    const etag = (await f.send("HEAD", "/media/a")).headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]+-0"$/);
    expect(all(await text("/media?list-type=2"), "ETag")).toEqual([etag!.replaceAll('"', "&#34;")]);
    expect(await code("GET", "/media/a", { headers: { "If-Match": etag! } })).toBe("200");
  });

  test("a part is sent for If-Range only when the tag is the strong one", async () => {
    const etag = await put("a", "hello");
    const ranged = async (tag: string) => {
      const res = await f.send("GET", "/media/a", { headers: { Range: "bytes=1-2", "If-Range": tag } });
      return [res.status, await res.text()];
    };
    expect(await ranged(etag)).toEqual([206, "el"]);
    expect(await ranged(`W/${etag}`)).toEqual([200, "hello"]);
  });

  test("a gzip object goes out as it was stored, whatever the client accepts", async () => {
    const stored = new Uint8Array(gzipSync("hello"));
    await put("a.gz", stored, { "Content-Encoding": "gzip" });
    const res = await f.send("GET", "/media/a.gz", { headers: { Range: "bytes=4-9" } });
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(stored.slice(4, 10));
    expect(await codeOf(await f.send("PUT", "/media/b.gz", { body: "not gzip", headers: { "Content-Encoding": "gzip" } }))).toMatch(/^400 /);
  });

  test.each([
    ["bytes=1-2", 206, "el", "bytes 1-2/5"], ["bytes=3-", 206, "lo", "bytes 3-4/5"], ["bytes=-2", 206, "lo", "bytes 3-4/5"],
    ["bytes=0-1,3-4", 200, "hello", null],
  ])("Range %s answers %i", async (range, status, body, contentRange) => {
    await put("a", "hello");
    const res = await f.send("GET", "/media/a", { headers: { Range: range } });
    expect([res.status, await res.text(), res.headers.get("Content-Range")]).toEqual([status, body, contentRange]);
    expect((await f.send("HEAD", "/media/a", { headers: { Range: range } })).status).toBe(status);
  });

  test("a range past the end is refused, and If-Range serves the whole of a changed object", async () => {
    const etag = await put("a", "hello");
    expect(await code("GET", "/media/a", { headers: { Range: "bytes=5-" } })).toBe("416 InvalidRange");
    expect(await text("/media/a", { headers: { Range: "bytes=0-0", "If-Range": etag } })).toBe("h");
    expect(await text("/media/a", { headers: { Range: "bytes=0-0", "If-Range": '"x"' } })).toBe("hello");
  });

  test("read conditions answer 304 and 412", async () => {
    const etag = await put("a", "hello");
    const unchanged = await f.send("GET", "/media/a", { headers: { "If-None-Match": etag } });
    expect([unchanged.status, await unchanged.text(), unchanged.headers.get("ETag")]).toEqual([304, "", etag]);
    expect(await code("GET", "/media/a", { headers: { "If-Match": '"x"' } })).toBe("412 PreconditionFailed");
    expect(await code("GET", "/media/a", { headers: { "If-Unmodified-Since": "Mon, 01 Jan 2001 00:00:00 GMT" } })).toBe("412 PreconditionFailed");
    expect((await f.send("HEAD", "/media/a", { headers: { "If-Modified-Since": new Date(Date.now() + 5000).toUTCString() } })).status).toBe(304);
  });

  test("the checksum of the stored bytes comes when asked for, and never on a range", async () => {
    await put("a", "hello");
    const asked = { "x-amz-checksum-mode": "ENABLED" };
    const { value } = checksumOf("crc32c", new TextEncoder().encode("hello"));
    expect((await f.send("GET", "/media/a", { headers: asked })).headers.get("x-amz-checksum-crc32c")).toBe(value);
    expect((await f.send("GET", "/media/a")).headers.get("x-amz-checksum-crc32c")).toBeNull();
    expect((await f.send("GET", "/media/a", { headers: { ...asked, Range: "bytes=0-1" } })).headers.get("x-amz-checksum-crc32c")).toBeNull();
  });

  test("a body that is not what was signed or declared leaves the live object as it was", async () => {
    await put("a", "live");
    expect(await code("PUT", "/media/a", { body: "hello", sent: "hellO" })).toBe("400 XAmzContentSHA256Mismatch");
    expect(await code("PUT", "/media/a", { body: "hello", headers: { "x-amz-checksum-crc32": crc("other") } })).toBe("400 BadDigest");
    expect(await code("PUT", "/media/a", { body: "hello", headers: { "Content-MD5": "AAAAAAAAAAAAAAAAAAAAAA==" } })).toBe("400 BadDigest");
    expect(await code("PUT", "/media/new", { body: "", headers: { "x-amz-checksum-crc32": crc("other") } })).toBe("400 BadDigest");
    expect(await text("/media/a")).toBe("live");
    expect(await code("GET", "/media/new")).toBe("404 NoSuchKey");
    const good = await f.send("PUT", "/media/a", { body: "hello", headers: { "x-amz-checksum-crc32": crc("hello"), "x-amz-sdk-checksum-algorithm": "CRC32" } });
    expect(good.headers.get("x-amz-checksum-crc32")).toBe(crc("hello"));
  });

  test("write conditions hold", async () => {
    const etag = await put("a", "1");
    expect(await code("PUT", "/media/a", { body: "2", headers: { "If-None-Match": "*" } })).toBe("412 PreconditionFailed");
    expect(await code("PUT", "/media/b", { body: "2", headers: { "If-None-Match": "*" } })).toBe("200");
    expect(await code("PUT", "/media/a", { body: "2", headers: { "If-Match": '"x"' } })).toBe("412 PreconditionFailed");
    expect(await code("PUT", "/media/a", { body: "2", headers: { "If-Match": `W/${etag}` } })).toBe("412 PreconditionFailed");
    expect(await code("PUT", "/media/c", { body: "2", headers: { "If-Match": etag } })).toBe("404 NoSuchKey");
    expect(await code("PUT", "/media/a", { body: "2", headers: { "If-None-Match": etag } })).toBe("501 NotImplemented");
    expect(await text("/media/a")).toBe("1");
    expect(await code("PUT", "/media/a", { body: "2", headers: { "If-Match": etag } })).toBe("200");
    expect(await text("/media/a")).toBe("2");
  });

  test("an ACL sets a new object's access, and one that contradicts a live object is refused", async () => {
    await put("open", "x", { "x-amz-acl": "public-read" });
    await put("closed", "x");
    expect([await isPublic("open"), await isPublic("closed")]).toEqual([true, false]);
    expect(await code("PUT", "/media/open", { body: "y", headers: { "x-amz-acl": "private" } })).toBe("400 InvalidArgument");
    expect(await code("PUT", "/media/n", { body: "y", headers: { "x-amz-acl": "authenticated-read" } })).toBe("400 InvalidArgument");
    expect(await code("PUT", "/media/n", { body: "y", headers: { "x-amz-storage-class": "GLACIER" } })).toBe("501 NotImplemented");
    expect(await code("PUT", "/media/n", { body: "y", headers: { "x-amz-server-side-encryption": "AES256" } })).toBe("501 NotImplemented");
  });

  test.each(["x-goog-acl", "x-goog-grant-read"])("an %s header, which no S3 request reads, is refused", async (name) => {
    const bucket = f.compat.buckets.get("media" as BucketName)!;
    f.compat.buckets.set("media", { ...bucket, defaultObjectAccess: "public" });
    await put("source", "x");
    const headers = { [name]: "private" };
    expect(await code("PUT", "/media/n", { body: "y", headers })).toBe("501 NotImplemented");
    expect(await code("PUT", `/media/n?${name}=private`, { presign: 60, body: "y" })).toBe("501 NotImplemented");
    expect(await code("PUT", "/media/n", { headers: { ...headers, "x-amz-copy-source": "media/source" } })).toBe("501 NotImplemented");
    expect(await code("POST", "/media/n?uploads", { headers })).toBe("501 NotImplemented");
    const added = (request: Request) => new Request(request, { headers: { ...Object.fromEntries(request.headers), ...headers } });
    expect(await code("PUT", "/media/n", { presign: 60, body: "y", change: added })).toBe("403 AccessDenied");
    expect(await code("GET", "/media/n")).toBe("404 NoSuchKey");
  });

  test("an ACL counts on a presigned URL only when the URL signs it", async () => {
    const added = (request: Request) => {
      const headers = new Headers(request.headers);
      headers.set("x-amz-acl", "public-read");
      return new Request(request, { headers });
    };
    expect(await code("PUT", "/media/a", { presign: 60, body: "x", change: added })).toBe("403 AccessDenied");
    expect(await code("PUT", "/media/a?x-amz-acl=public-read", { presign: 60, body: "x" })).toBe("200");
    expect(await isPublic("a")).toBe(true);
  });

  test("a response override renames a download, and cannot make a browser run one", async () => {
    await put("page.html", "<script>", { "Content-Type": "text/html" });
    const res = await f.send("GET", "/media/page.html?response-content-disposition=attachment%3B%20filename%3D%22x.html%22&response-content-type=text%2Fplain");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="x.html"');
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    const forced = await f.send("GET", "/media/page.html?response-content-type=image%2Fsvg%2Bxml");
    expect(forced.headers.get("Content-Disposition")).toMatch(/^attachment/);
    expect(forced.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(await code("GET", "/media/page.html?response-content-disposition=inline")).toBe("400 InvalidArgument");
    expect(await code("GET", "/media/page.html?response-content-disposition=a%0D%0Ab")).toBe("400 InvalidArgument");
    expect(await code("GET", "/media/page.html?response-content-encoding=br")).toBe("501 NotImplemented");
  });

  test("keys are read from the raw path once", async () => {
    await put("a%252Fb", "escaped");
    await put("a%2Bb%26%3D", "signs");
    await put("%E3%81%82", "utf8");
    expect(all(await text("/media?list-type=2"), "Key")).toEqual(["a%2Fb", "a+b&#38;=", "\u3042"]);
    expect(await text("/media/a%252Fb")).toBe("escaped");
    expect(await code("GET", "/media/a%2Fb")).toBe("404 NoSuchKey");
    expect(await code("PUT", `/media/${"k".repeat(1025)}`, { body: "x" })).toBe("400 KeyTooLongError");
  });
});

describe("ListObjectsV2", () => {
  beforeEach(async () => {
    for (const key of ["a.txt", "dir/1", "dir/2", "dir/sub/3", "z%20%26.txt"]) await put(key);
  });
  const list = (query: string) => text(`/media?list-type=2${query}`);

  test("pages through every key with its token", async () => {
    const keys: string[] = [];
    let token = "";
    for (let page = 0; page < 10; page++) {
      const xml = await list(`&max-keys=2${token && `&continuation-token=${encodeURIComponent(token)}`}`);
      keys.push(...all(xml, "Key"));
      expect(all(xml, "IsTruncated")[0]).toBe(String(all(xml, "NextContinuationToken").length > 0));
      [token] = all(xml, "NextContinuationToken");
      if (!token) break;
    }
    expect(keys).toEqual(["a.txt", "dir/1", "dir/2", "dir/sub/3", "z &#38;.txt"]);
  });

  test("groups by the delimiter, starts after a key, and encodes names", async () => {
    const rolled = await list("&delimiter=%2F");
    expect(all(rolled, "Key")).toEqual(["a.txt", "z &#38;.txt"]);
    expect(rolled).toContain("<CommonPrefixes><Prefix>dir/</Prefix></CommonPrefixes>");
    expect(all(rolled, "KeyCount")).toEqual(["3"]);
    expect(all(await list("&prefix=dir%2F&start-after=dir%2F1"), "Key")).toEqual(["dir/2", "dir/sub/3"]);
    expect(all(await list("&prefix=z&encoding-type=url"), "Key")).toEqual(["z%20%26.txt"]);
    expect(all(await list("&max-keys=0"), "Key")).toEqual([]);
    expect(all(await list("&max-keys=5000"), "MaxKeys")).toEqual(["1000"]);
  });

  test.each([
    ["&delimiter=-", "501 NotImplemented"], ["&fetch-owner=true", "501 NotImplemented"], ["&max-keys=-1", "400 InvalidArgument"],
    ["&encoding-type=xml", "400 InvalidArgument"], ["&continuation-token=%21", "400 InvalidArgument"],
  ])("%s is refused", async (query, expected) => {
    expect(await code("GET", `/media?list-type=2${query}`)).toBe(expected);
  });

  test("the first version of the listing and the service's bucket list are not implemented", async () => {
    expect(await code("GET", "/media")).toBe("501 NotImplemented");
    expect(await code("GET", "/")).toBe("501 NotImplemented");
  });

  test("HeadBucket and GetBucketLocation name the region", async () => {
    expect((await f.send("HEAD", "/media")).headers.get("x-amz-bucket-region")).toBe("eu-test-1");
    expect(await text("/media/?location")).toContain(">eu-test-1</LocationConstraint>");
    expect((await f.send("HEAD", "/other")).status).toBe(404);
  });
});

describe("DeleteObject and DeleteObjects", () => {
  const deletion = (keys: string[], extra = "") => `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${keys.map((k) => `<Object><Key>${k}</Key></Object>`).join("")}${extra}</Delete>`;

  test("deleting is idempotent", async () => {
    await put("a");
    expect(await code("DELETE", "/media/a")).toBe("204");
    expect(await code("DELETE", "/media/a")).toBe("204");
    expect(await code("GET", "/media/a")).toBe("404 NoSuchKey");
    expect(await code("DELETE", "/media/a", { headers: { "If-Match": "*" } })).toBe("501 NotImplemented");
  });

  test("several keys go in one request, and quiet mode reports only errors", async () => {
    for (const key of ["a", "b", "c"]) await put(key);
    const xml = await (await f.send("POST", "/media?delete", { body: deletion(["a", "b", "gone"]) })).text();
    expect(all(xml, "Key").sort()).toEqual(["a", "b", "gone"]);
    expect(xml).not.toContain("<Error>");
    expect(await (await f.send("POST", "/media?delete", { body: deletion(["c"], "<Quiet>true</Quiet>") })).text()).not.toContain("<Key>");
    expect(all(await text("/media?list-type=2"), "Key")).toEqual([]);
  });

  test("the keys are not read for a caller who may not delete", async () => {
    await put("a");
    const viewer = await f.keyFor("viewer");
    let read = false;
    const body = deletion(["a"]);
    const res = await f.send("POST", "/media?delete", {
      body,
      change: (request) => new Request(request, {
        body: new ReadableStream({
          pull(controller) {
            read = true;
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          },
        }, { highWaterMark: 0 }),
        duplex: "half",
      } as RequestInit),
    }, viewer);
    expect([await codeOf(res), read]).toEqual(["403 AccessDenied", false]);
    expect(await code("GET", "/media/a")).toBe("200");
  });

  test("keys past what one invocation can delete answer a retryable error and stay", async () => {
    f = await s3Fixture({ deletesPerRequest: 2 });
    for (const key of ["a", "b", "c"]) await put(key);
    const xml = await (await f.send("POST", "/media?delete", { body: deletion(["a", "b", "c"]) })).text();
    expect(xml).toMatch(/<Error><Key>c<\/Key><Code>SlowDown<\/Code>/);
    expect(all(await text("/media?list-type=2"), "Key")).toEqual(["c"]);
  });

  test.each<[string, string, string]>([
    ["over 1000 keys", deletion(Array.from({ length: 1001 }, (_, i) => `k${i}`)), "400 MalformedXML"],
    ["no keys", deletion([]), "400 MalformedXML"],
    ["a DTD", `<!DOCTYPE Delete [<!ENTITY a "a">]>${deletion(["&a;"])}`, "400 MalformedXML"],
    ["a version", deletion([], "<Object><Key>a</Key><VersionId>1</VersionId></Object>"), "501 NotImplemented"],
    ["too long a body", " ".repeat(2 * 1024 * 1024 + 1), "400 MaxMessageLengthExceeded"],
  ])("a body with %s is refused and deletes nothing", async (_, body, expected) => {
    await put("a");
    expect(await code("POST", "/media?delete", { body })).toBe(expected);
    expect(await text("/media/a")).toBe("a");
  });
});

describe("multipart uploads", () => {
  const begin = async (key: string, headers: Record<string, string> = {}) =>
    all(await (await f.send("POST", `/media/${key}?uploads`, { headers })).text(), "UploadId")[0];
  const part = (key: string, id: string, n: number, body: string, headers = {}) => f.send("PUT", `/media/${key}?partNumber=${n}&uploadId=${id}`, { body, headers });
  const listed = (parts: [number, string][], extra = "") => `<CompleteMultipartUpload>${parts.map(([n, etag]) =>
    `<Part><PartNumber>${n}</PartNumber><ETag>${etag}</ETag>${extra}</Part>`).join("")}</CompleteMultipartUpload>`;
  const complete = (key: string, id: string, body: string, headers = {}) => f.send("POST", `/media/${key}?uploadId=${id}`, { body, headers });

  test("create, upload, list, complete, and read back under the tag Complete answered", async () => {
    const id = await begin("big", { "Content-Type": "a/b", "x-amz-meta-k": "v", "x-amz-acl": "public-read", "x-amz-checksum-algorithm": "CRC32" });
    const second = (await part("big", id, 2, "world", { "x-amz-checksum-crc32": crc("world") })).headers.get("ETag")!;
    const first = (await part("big", id, 1, "hello ")).headers.get("ETag")!;
    expect(first).toBe(`"${md5("hello ")}"`);
    const parts = await text(`/media/big?uploadId=${id}`);
    expect(all(parts, "PartNumber")).toEqual(["1", "2"]);
    expect(all(parts, "ChecksumCRC32")).toEqual([crc("world")]);
    const paged = await text(`/media/big?uploadId=${id}&max-parts=1`);
    expect([all(paged, "PartNumber"), all(paged, "IsTruncated"), all(paged, "NextPartNumberMarker")]).toEqual([["1"], ["true"], ["1"]]);
    const body = listed([[1, first], [2, second.replaceAll('"', "&quot;")]]);
    const done = await complete("big", id, body, { "x-amz-checksum-crc32": crc("hello world"), "x-amz-checksum-type": "FULL_OBJECT", "x-amz-mp-object-size": "11" });
    const xml = await done.text();
    expect(all(xml, "Location")).toEqual([`${S3}/media/big`]);
    const head = await f.send("HEAD", "/media/big");
    expect(all(xml, "ETag")).toEqual([head.headers.get("ETag")!.replaceAll('"', "&#34;")]);
    expect(head.headers.get("x-amz-meta-k")).toBe("v");
    expect(await text("/media/big")).toBe("hello world");
    expect(await isPublic("big")).toBe(true);
    expect(await (await complete("big", id, body)).text()).toBe(xml);
    expect(await codeOf(await part("big", id, 3, "late"))).toBe("404 NoSuchUpload");
  });

  test("a condition on Complete holds, and a repeated Complete is not held to it", async () => {
    const id = await begin("a");
    const etag = (await part("a", id, 1, "x")).headers.get("ETag")!;
    const once = { "If-None-Match": "*" };
    expect((await complete("a", id, listed([[1, etag]]), once)).status).toBe(200);
    expect((await complete("a", id, listed([[1, etag]]), once)).status).toBe(200);
    const again = await begin("a");
    const other = (await part("a", again, 1, "y")).headers.get("ETag")!;
    expect(await codeOf(await complete("a", again, listed([[1, other]]), once))).toBe("412 PreconditionFailed");
    expect(await text("/media/a")).toBe("x");
  });

  test("a malformed list of parts is refused and leaves the upload open", async () => {
    const id = await begin("a");
    const etag = (await part("a", id, 1, "x")).headers.get("ETag")!;
    await part("a", id, 2, "y");
    for (const [body, expected] of [
      ["<CompleteMultipartUpload></CompleteMultipartUpload>", "400 MalformedXML"],
      ["<Other/>", "400 MalformedXML"],
      [listed([[2, etag], [1, etag]]), "400 InvalidPartOrder"],
      [listed([[1, etag], [1, etag]]), "400 InvalidPartOrder"],
      [listed([[2, etag]]), "400 InvalidPart"],
      [listed([[1, etag]], `<ChecksumCRC32>${crc("z")}</ChecksumCRC32>`), "400 InvalidPart"],
    ]) expect(await codeOf(await complete("a", id, body))).toBe(expected);
    expect(await codeOf(await complete("a", id, listed([[1, etag]]), { "x-amz-checksum-crc32": `${crc("x")}-1`, "x-amz-checksum-type": "FULL_OBJECT" })))
      .toBe("400 InvalidRequest");
    expect((await complete("a", id, listed([[1, etag]]))).status).toBe(200);
  });

  test("a part that is not what it declared is not stored", async () => {
    const id = await begin("a");
    expect(await codeOf(await part("a", id, 1, "x", { "x-amz-checksum-crc32": crc("y") }))).toBe("400 BadDigest");
    expect(all(await text(`/media/a?uploadId=${id}`), "PartNumber")).toEqual([]);
    for (const n of [0, 10001, "x"]) expect(await code("PUT", `/media/a?partNumber=${n}&uploadId=${id}`, { body: "x" })).toBe("400 InvalidArgument");
  });

  test("abort ends an upload, and another key pair cannot see it", async () => {
    const id = await begin("a");
    const other = await f.keyFor();
    expect(await codeOf(await f.send("GET", `/media/a?uploadId=${id}`, {}, other))).toBe("404 NoSuchUpload");
    expect(await code("DELETE", `/media/a?uploadId=${id}`)).toBe("204");
    expect(await code("DELETE", `/media/a?uploadId=${id}`)).toBe("404 NoSuchUpload");
  });

  test("parts are copied from an object, whole or by range", async () => {
    await put("src", "0123456789");
    const id = await begin("dst");
    const copy = async (n: number, headers = {}) => {
      const res = await f.send("PUT", `/media/dst?partNumber=${n}&uploadId=${id}`, { headers: { "x-amz-copy-source": "/media/src", ...headers } });
      return [res.status, all(await res.text(), "ETag")[0]] as const;
    };
    const [, first] = await copy(1, { "x-amz-copy-source-range": "bytes=2-4" });
    const [, second] = await copy(2);
    expect((await copy(3, { "x-amz-copy-source-range": "bytes=5-10" }))[0]).toBe(400);
    expect((await copy(3, { "x-amz-copy-source-range": "bytes=-3" }))[0]).toBe(400);
    expect((await copy(3, { "x-amz-copy-source-if-match": "x" }))[0]).toBe(412);
    expect((await complete("dst", id, listed([[1, first], [2, second]]))).status).toBe(200);
    expect(await text("/media/dst")).toBe("2340123456789");
  });
});

describe("CopyObject", () => {
  const copy = (to: string, source: string, headers: Record<string, string> = {}) =>
    f.send("PUT", `/media/${to}`, { headers: { "x-amz-copy-source": source, ...headers } });

  test("copies an escaped key with its metadata, or replaces it", async () => {
    const etag = await put("a%20b", "hello", { "Content-Type": "a/b", "x-amz-meta-k": "v" });
    expect(all(await (await copy("c", "media/a%20b")).text(), "ETag")).toEqual([etag.replaceAll('"', "&#34;")]);
    expect((await f.send("HEAD", "/media/c")).headers.get("x-amz-meta-k")).toBe("v");
    await copy("d", "/media/a%20b", { "x-amz-metadata-directive": "REPLACE", "Content-Type": "c/d" });
    const replaced = (await f.send("HEAD", "/media/d")).headers;
    expect([replaced.get("Content-Type"), replaced.get("x-amz-meta-k")]).toEqual(["c/d", null]);
  });

  test("onto itself needs new metadata", async () => {
    await put("a", "hello");
    expect(await codeOf(await copy("a", "/media/a"))).toBe("400 InvalidRequest");
    expect((await copy("a", "/media/a", { "x-amz-metadata-directive": "REPLACE", "x-amz-meta-n": "1" })).status).toBe(200);
    expect((await f.send("HEAD", "/media/a")).headers.get("x-amz-meta-n")).toBe("1");
    expect(await text("/media/a")).toBe("hello");
  });

  test.each<[string, Record<string, string>, string]>([
    ["/other/a", {}, "404 NoSuchBucket"],
    ["/nowhere/a", {}, "404 NoSuchBucket"],
    ["/media/gone", {}, "404 NoSuchKey"],
    ["media", {}, "400 InvalidArgument"],
    ["/media/a?versionId=1", {}, "501 NotImplemented"],
    ["arn:aws:s3:::media/a", {}, "501 NotImplemented"],
    ["/media/a", { "x-amz-copy-source-if-none-match": "*" }, "412 PreconditionFailed"],
    ["/media/a", { "x-amz-copy-source-if-modified-since": new Date(Date.now() + 9000).toUTCString() }, "412 PreconditionFailed"],
    ["/media/a", { "x-amz-metadata-directive": "MERGE" }, "400 InvalidArgument"],
    ["/media/a", { "x-amz-tagging-directive": "COPY" }, "501 NotImplemented"],
  ])("from %s with %j is refused", async (source, headers, expected) => {
    await put("a", "hello");
    expect(await codeOf(await copy("b", source, headers))).toBe(expected);
    expect(await code("GET", "/media/b")).toBe("404 NoSuchKey");
  });
});

test("a browser origin on the list may read answers, errors included, and a preflight needs no signature", async () => {
  const { s3App } = await import("./app");
  const { secretBox } = await import("../access-key");
  const { parseKeyRing } = await import("../../auth/key-ring");
  const { S3_HOST, S3_REGION } = await import("../../../adapters/memory/s3-fixture");
  const { testKeyRing } = await import("../../../adapters/memory/key-ring");
  const { deps } = await compatFixture({ credentialedOrigins: ["https://app.example.test"] });
  const secrets = secretBox(parseKeyRing("COMPAT_SECRET_KEYS", testKeyRing("a")));
  const app = s3App(deps, { host: S3_HOST, region: S3_REGION, secrets, deletesPerRequest: 9 }, "https://serve.example.test");
  const from = (origin: string, method = "GET") => app.fetch(new Request(`${S3}/media/a`, { method, headers: { Origin: origin, "Access-Control-Request-Headers": "content-type" } }));
  expect((await from("https://app.example.test")).headers.get("Access-Control-Allow-Origin")).toBe("https://app.example.test");
  expect((await from("https://else.example.test")).headers.get("Access-Control-Allow-Origin")).toBeNull();
  const preflight = await from("https://app.example.test", "OPTIONS");
  expect([preflight.status, preflight.headers.get("Access-Control-Allow-Headers")]).toEqual([204, "content-type"]);
});

test("a viewer's Complete is refused before its body is parsed", async () => {
  const f = await s3Fixture();
  const viewer = await f.keyFor("viewer");
  const editor = await f.keyFor("editor");
  const complete = (as: typeof viewer) => f.send("POST", "/media/x?uploadId=z", { body: "<not xml" }, as);
  expect(await codeOf(await complete(viewer))).toBe("403 AccessDenied");
  expect(await codeOf(await complete(editor))).toBe("400 MalformedXML");
});

test("a key at its limit of unfinished uploads is told to slow down, on either API, until one ends", async () => {
  const gcsKey = await keyFor(f, "editor");
  const auth = bearer(await accessToken(f, gcsKey));
  const begin = () => f.send("POST", "/media/big.bin?uploads=");
  const resumable = () => onApi(f, "/upload/storage/v1/b/media/o?uploadType=resumable&name=big.bin", { method: "POST", headers: auth });
  const id = /<UploadId>(.*?)</.exec(await (await begin()).text())![1];
  expect((await resumable()).status).toBe(200);
  for (const first of [...f.compat.uploads.values()]) {
    for (let i = 1; i < OPEN_UPLOADS_PER_CREDENTIAL; i++) f.compat.uploads.set(`${first.id}-${i}`, { ...first, id: `${first.id}-${i}` as UploadId });
  }
  const refused = await begin();
  expect([refused.headers.get("Retry-After"), await codeOf(refused)]).toEqual(["1", "503 SlowDown"]);
  const refusedJson = await resumable();
  expect([refusedJson.status, refusedJson.headers.get("Retry-After")]).toEqual([429, "1"]);
  expect(await refusedJson.json()).toMatchObject({ error: { code: 429, errors: [{ reason: "rateLimitExceeded" }] } });
  expect((await f.send("PUT", "/media/small.txt", { body: "x" })).status).toBe(200);
  expect((await f.send("DELETE", `/media/big.bin?uploadId=${id}`)).status).toBe(204);
  expect((await begin()).status).toBe(200);
});
