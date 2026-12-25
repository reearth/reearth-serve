import { gunzipSync, gzipSync } from "node:zlib";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { deflated, MOUNT, stored } from "../../../adapters/memory/mount-fixture";
import { codeOf, s3Fixture, type S3Fixture, type S3Request } from "../../../adapters/memory/s3-fixture";
import { writeZip } from "../../../adapters/memory/zip";
import { MAX_DECODED_BEFORE_RANGE } from "../../file/handler";
import type { BucketName } from "../model";

const TEXT = "0123456789".repeat(40);
const DIR = "assets/ab/cd";
let f: S3Fixture;
let as: Awaited<ReturnType<S3Fixture["keyFor"]>>;

beforeEach(async () => {
  f = await s3Fixture();
  await f.compat.insertBucket({ name: "mounted" as BucketName, projectId: "p1", mount: MOUNT, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  as = await f.keyFor("editor", "mounted");
  const zip = writeZip([deflated("deflated.txt", TEXT), stored("stored.txt", TEXT)]);
  expect(await send("PUT", `${DIR}/a.zip`, { body: new Uint8Array(zip) })).toHaveProperty("status", 200);
});

const send = (method: string, key: string, opts: S3Request = {}) => f.send(method, `/mounted/${key}`, opts, as);

describe.each(["deflated.txt", "stored.txt"])("the S3 API on the mounted entry %s", (name) => {
  const key = `${DIR}/a/${name}`;

  test("reads the unpacked bytes, whole and in part, under one ETag", async () => {
    const whole = await send("GET", key);
    expect([whole.status, whole.headers.get("Content-Encoding"), whole.headers.get("Content-Length")]).toEqual([200, null, "400"]);
    expect(await whole.text()).toBe(TEXT);
    const part = await send("GET", key, { headers: { Range: "bytes=13-17" } });
    expect([part.status, await part.text(), part.headers.get("Content-Range")]).toEqual([206, "34567", "bytes 13-17/400"]);
    const head = await send("HEAD", key);
    expect(head.headers.get("Content-Length")).toBe("400");
    const etag = head.headers.get("ETag")!;
    expect([whole.headers.get("ETag"), part.headers.get("ETag")]).toEqual([etag, etag]);
    expect(etag).toMatch(/-/);
    expect((await send("GET", key, { headers: { "If-None-Match": etag } })).status).toBe(304);
  });

  test("copies the unpacked bytes, as an object and as a part", async () => {
    const source = `/mounted/${key}`;
    expect((await send("PUT", "copy.txt", { headers: { "x-amz-copy-source": source } })).status).toBe(200);
    expect(await (await send("GET", "copy.txt")).text()).toBe(TEXT);

    const id = /<UploadId>(.*?)</.exec(await (await send("POST", "parts.txt?uploads=")).text())![1];
    const part = await send("PUT", `parts.txt?partNumber=1&uploadId=${id}`, {
      headers: { "x-amz-copy-source": source, "x-amz-copy-source-range": "bytes=10-24" },
    });
    const etag = /<ETag>(?:&#34;)?([0-9a-f]+)/.exec(await part.text())![1];
    const body = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag}</ETag></Part></CompleteMultipartUpload>`;
    expect((await send("POST", `parts.txt?uploadId=${id}`, { body })).status).toBe(200);
    expect(await (await send("GET", "parts.txt")).text()).toBe("012345678901234");
  });

  test("cannot be written, and a delete leaves it", async () => {
    expect(await codeOf(await send("PUT", key, { body: "x" }))).toBe("400 InvalidRequest");
    expect((await send("DELETE", key)).status).toBe(204);
    expect(await (await send("GET", key)).text()).toBe(TEXT);
  });

  test("another bucket's key cannot read or copy it", async () => {
    const other = await f.keyFor("editor", "media");
    expect(await codeOf(await f.send("GET", `/mounted/${key}`, {}, other))).toBe("404 NoSuchBucket");
    expect(await codeOf(await f.send("PUT", "/media/stolen", { headers: { "x-amz-copy-source": `/mounted/${key}` } }, other))).toBe("404 NoSuchBucket");
  });
});

test("a listing over S3 names the original and its entries with their unpacked sizes", async () => {
  const xml = await (await f.send("GET", `/mounted?list-type=2&prefix=${encodeURIComponent(`${DIR}/`)}`, {}, as)).text();
  expect([...xml.matchAll(/<Key>(.*?)<\/Key>/g)].map((m) => m[1])).toEqual(["a.zip", "a/deflated.txt", "a/stored.txt"].map((n) => `${DIR}/${n}`));
  expect([...xml.matchAll(/<Size>(.*?)<\/Size>/g)].slice(1).map((m) => m[1])).toEqual(["400", "400"]);
});

test("an object stored as gzip still goes out as gzip", async () => {
  expect((await send("PUT", "plain.gz", { body: new Uint8Array(gzipSync(TEXT)), headers: { "Content-Encoding": "gzip" } })).status).toBe(200);
  const res = await send("GET", "plain.gz");
  expect(res.headers.get("Content-Encoding")).toBe("gzip");
  expect(gunzipSync(new Uint8Array(await res.arrayBuffer())).toString()).toBe(TEXT);
});

test("a multipart upload to an entry's key is refused before any part is sent", async () => {
  const begin = (key: string) => send("POST", `${key}?uploads`);
  expect(await codeOf(await begin(`${DIR}/a/stored.txt`))).toBe("400 InvalidRequest");
  expect((await begin(`${DIR}/a/new.txt`)).status).toBe(200);
});

describe("a range that starts far into a deflated entry", { timeout: 30_000 }, () => {
  const FAR = "0123456789".repeat(MAX_DECODED_BEFORE_RANGE / 10 + 100);
  const FAR_DIR = "assets/ef/gh";
  const START = FAR.length - 10;
  const headers = { Range: `bytes=${START}-` };
  const answer = async (res: Response) => [res.status, res.headers.get("Content-Range"), res.headers.get("Content-Length"), await res.text()];
  const PART = [206, `bytes ${START}-${FAR.length - 1}/${FAR.length}`, "10", "0123456789"];
  let zip: Uint8Array;
  beforeAll(() => { zip = writeZip([deflated("far.txt", FAR), stored("far-stored.txt", FAR)]); }, 30_000);
  beforeEach(async () => { expect(await send("PUT", `${FAR_DIR}/b.zip`, { body: new Uint8Array(zip) })).toHaveProperty("status", 200); });

  test("is the part for a signed request, and the whole entry for a presigned URL", async () => {
    expect(await answer(await send("GET", `${FAR_DIR}/b/far.txt`, { headers }))).toEqual(PART);
    expect(await answer(await send("GET", `${FAR_DIR}/b/far.txt`, { headers, presign: 60 }))).toEqual([200, null, String(FAR.length), FAR]);
    expect(await answer(await send("HEAD", `${FAR_DIR}/b/far.txt`, { headers }))).toEqual([...PART.slice(0, 3), ""]);
    expect(await answer(await send("HEAD", `${FAR_DIR}/b/far.txt`, { headers, presign: 60 }))).toEqual([200, null, String(FAR.length), ""]);
  });

  test("is the part for both when the entry is stored as it is", async () => {
    expect(await answer(await send("GET", `${FAR_DIR}/b/far-stored.txt`, { headers }))).toEqual(PART);
    expect(await answer(await send("GET", `${FAR_DIR}/b/far-stored.txt`, { headers, presign: 60 }))).toEqual(PART);
    expect(await answer(await send("HEAD", `${FAR_DIR}/b/far-stored.txt`, { headers, presign: 60 }))).toEqual([...PART.slice(0, 3), ""]);
  });
});
