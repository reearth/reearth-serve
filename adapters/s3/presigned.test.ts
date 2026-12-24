import { describe, expect, test } from "vitest";
import { S3Client } from "./client";
import { parseS3Config } from "./config";
import { errorXml, fakeStore, SECRET } from "./fake-store";
import { S3PresignedUrlGenerator } from "./presigned";

function generator(overrides: Record<string, string> = {}): S3PresignedUrlGenerator {
  const config = parseS3Config({
    OBJECT_STORE_ENDPOINT: "https://s3.example.com",
    OBJECT_STORE_ACCESS_KEY_ID: "key-id",
    OBJECT_STORE_SECRET_ACCESS_KEY: SECRET,
    OBJECT_STORE_BUCKET: "bkt",
    ...overrides,
  });
  if (!config) throw new Error("the test configuration is empty");
  return new S3PresignedUrlGenerator(new S3Client(config));
}

describe("presigned URLs", () => {
  test("carry the requested expiry and cover the content headers", async () => {
    const put = await generator().generatePutUrl("a/b.txt", "text/plain", 90, { contentEncoding: "gzip" });
    expect(put.headers).toEqual({});
    const url = new URL(put.url);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("90");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-encoding;content-type;host");
    expect(url.href).not.toContain(SECRET);
  });

  test("a declared SHA-256 is signed and handed back for the client to send", async () => {
    const { url, headers } = await generator().generatePutUrl("a", "text/plain", 60, { sha256: "00".repeat(32) });
    expect(headers).toEqual({ "x-amz-checksum-sha256": Buffer.alloc(32).toString("base64") });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host;x-amz-checksum-sha256");
  });

  test.each([0, -1, 1.5, 604_801, Number.NaN, Number.POSITIVE_INFINITY])("an expiry of %s seconds is refused", async (seconds) => {
    await expect(generator().generatePutUrl("a", "text/plain", seconds)).rejects.toThrow(RangeError);
    await expect(generator().generateUploadPartUrl("a", "id", 1, seconds)).rejects.toThrow(RangeError);
  });

  test("the longest and shortest expiry are accepted", async () => {
    for (const seconds of [1, 604_800]) {
      expect((await generator().generatePutUrl("a", "text/plain", seconds)).url).toContain(`X-Amz-Expires=${seconds}`);
    }
  });

  test("use the public endpoint, in either addressing style", async () => {
    const publicEndpoint = { OBJECT_STORE_PUBLIC_ENDPOINT: "https://files.example.com" };
    const { url: path } = await generator(publicEndpoint).generatePutUrl("a", "text/plain", 60);
    expect(path).toMatch(/^https:\/\/files\.example\.com\/bkt\/a\?/);
    const { url: virtual } = await generator({ ...publicEndpoint, OBJECT_STORE_PATH_STYLE: "false" }).generatePutUrl("/a", "text/plain", 60);
    expect(virtual).toMatch(/^https:\/\/bkt\.files\.example\.com\/\/a\?/);
  });

  test("reserved characters stay in the key and in the upload ID", async () => {
    const url = await generator().generateUploadPartUrl("a b/c?d#e+%2e%2e", "id +&x=1", 3, 60);
    expect(new URL(url).pathname).toBe("/bkt/a%20b/c%3Fd%23e%2B%252e%252e");
    expect(new URL(url).searchParams.get("uploadId")).toBe("id +&x=1");
    expect(url).toContain("uploadId=id%20%2B");
  });

  test.each(["", ".", "..", "a/../b", "a/./b", "a/..", "a\0b", "a\ud800", "é".repeat(513)])(
    "no URL is made for the key %j",
    async (key) => {
      await expect(generator().generatePutUrl(key, "text/plain", 60)).rejects.toThrow("cannot be stored");
      await expect(generator().generateUploadPartUrl(key, "id", 1, 60)).rejects.toThrow("cannot be stored");
    },
  );
});

describe("completing an upload", () => {
  test("sends the parts in order and leaves the caller's list alone", async () => {
    let body = "";
    const store = await fakeStore(async (req, res) => {
      for await (const chunk of req) body += chunk;
      res.end("<CompleteMultipartUploadResult><ETag>x</ETag></CompleteMultipartUploadResult>");
    });
    const parts = [2, 1].map((partNumber) => ({ partNumber, etag: `e${partNumber}` }));
    await new S3PresignedUrlGenerator(store.client).completeMultipartUpload("a", "id", parts);
    expect([...body.matchAll(/<PartNumber>(\d)/g)].map((m) => m[1])).toEqual(["1", "2"]);
    expect(parts.map((p) => p.partNumber)).toEqual([2, 1]);
  });

  test.each([
    { name: "an error document", body: `\n \n${errorXml("InternalError")}`, code: "InternalError" },
    { name: "nothing", body: "", code: undefined },
  ])("a 200 that contains $name is a failure", async ({ body, code }) => {
    const store = await fakeStore((_, res) => void res.end(body));
    const completed = new S3PresignedUrlGenerator(store.client).completeMultipartUpload("a", "id", []);
    await expect(completed).rejects.toMatchObject({ name: "S3Error", status: 200, code });
  });
});

test("an upload without an ID in the answer is a failure", async () => {
  const store = await fakeStore((_, res) => void res.end(errorXml("InternalError")));
  const created = new S3PresignedUrlGenerator(store.client).createMultipartUpload("a", "text/plain");
  await expect(created).rejects.toMatchObject({ status: 200, code: "InternalError" });
});

test.each([
  { code: "NoSuchUpload", ok: true },
  { code: "NoSuchBucket", ok: false },
])("aborting when the store answers $code succeeds: $ok", async ({ code, ok }) => {
  const store = await fakeStore((_, res) => void res.writeHead(404).end(errorXml(code)));
  const aborted = new S3PresignedUrlGenerator(store.client).abortMultipartUpload("a", "id");
  if (ok) await aborted;
  else await expect(aborted).rejects.toMatchObject({ code });
});
