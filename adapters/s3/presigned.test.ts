import { setImmediate as nextTurn } from "node:timers/promises";
import { inspect } from "node:util";
import { describe, expect, test, vi } from "vitest";
import { S3Client, type S3ClientOptions } from "./client";
import { parseS3Config } from "./config";
import { errorXml, fakeStore, SECRET } from "./fake-store";
import { S3PresignedUrlGenerator } from "./presigned";

function generator(overrides: Record<string, string> = {}, options?: S3ClientOptions): S3PresignedUrlGenerator {
  const config = parseS3Config({
    OBJECT_STORE_ENDPOINT: "https://s3.example.com",
    OBJECT_STORE_ACCESS_KEY_ID: "key-id",
    OBJECT_STORE_SECRET_ACCESS_KEY: SECRET,
    OBJECT_STORE_BUCKET: "bkt",
    ...overrides,
  });
  if (!config) throw new Error("the test configuration is empty");
  return new S3PresignedUrlGenerator(new S3Client(config, options));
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

  test("the condition of a URL that may only create is signed and handed back", async () => {
    const { url, headers } = await generator().generatePutUrl("a", "text/plain", 60, { createOnly: true });
    expect(headers).toEqual({ "If-None-Match": "*" });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host;if-none-match");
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

describe("signing many URLs", () => {
  const partUrls = (urls: S3PresignedUrlGenerator, count: number) =>
    Array.from({ length: count }, (_, i) => urls.generateUploadPartUrl("a", "id", i + 1, 60));

  test("at most one of an upload's part URLs is signed per turn of the event loop", async () => {
    let started = 0;
    const urls = generator({}, { now: () => (started++, new Date()) });
    let finished = false;
    const parts = Promise.all(partUrls(urls, 50)).finally(() => (finished = true));

    let most = started;
    while (!finished) {
      const before = started;
      await nextTurn();
      most = Math.max(most, started - before);
    }
    expect(most).toBe(1);
    expect((await parts).map((url) => new URL(url).searchParams.get("partNumber"))).toEqual(
      Array.from({ length: 50 }, (_, i) => String(i + 1)),
    );
  });

  test("another upload does not wait for them all", async () => {
    const urls = generator();
    let signed = 0;
    const parts = partUrls(urls, 200).map((url) => url.then(() => signed++));
    await Promise.all([urls.generatePutUrl("b", "text/plain", 60), urls.generateUploadPartUrl("b", "other", 1, 60)]);
    expect(signed).toBeLessThan(100);
    await Promise.all(parts);
  });

  test("a part that cannot be signed does not stop the next one", async () => {
    const urls = generator();
    const refused = urls.generateUploadPartUrl("a", "id", 1, 0);
    const next = urls.generateUploadPartUrl("a", "id", 2, 60);
    await expect(refused).rejects.toThrow(RangeError);
    expect(await next).toContain("partNumber=2");
  });

  test("the signing key is derived once a day", async () => {
    let now = new Date("2026-01-01T23:59:59Z");
    const urls = generator({}, { now: () => now });
    const hmac = vi.spyOn(crypto.subtle, "sign");
    const cost = async () => {
      hmac.mockClear();
      const url = await urls.generatePutUrl("a", "text/plain", 60);
      return { url, hmacs: hmac.mock.calls.length };
    };
    const first = await cost();
    expect((await cost()).hmacs).toBeLessThan(first.hmacs);

    now = new Date("2026-01-02T00:00:00Z");
    const fresh = await generator({}, { now: () => now }).generatePutUrl("a", "text/plain", 60);
    expect((await cost()).url).toEqual(fresh);
    hmac.mockRestore();
  });

  test("the secret does not show when the client is inspected", async () => {
    const { client } = await fakeStore((_, res) => void res.end());
    await new S3PresignedUrlGenerator(client).generatePutUrl("a", "text/plain", 60);
    expect(inspect(client, { depth: null, showHidden: true })).not.toContain(SECRET);
  });
});

describe("completing an upload", () => {
  test.each([
    [400, "InvalidPart"], [400, "InvalidPartOrder"], [400, "EntityTooSmall"], [200, "InvalidPart"],
  ] as const)("recognizes rejected parts in a %i %s response", async (status, code) => {
    const store = await fakeStore((_, res) => void res.writeHead(status).end(errorXml(code)));
    const urls = new S3PresignedUrlGenerator(store.client);
    await expect(urls.completeMultipartUpload("a", "id", [])).rejects.toMatchObject({ name: "InvalidPartsError" });
  });

  test.each([
    [400, errorXml("InvalidPartNumber")], [503, errorXml("InvalidPart")], [200, "unreadable"],
    [400, "<Error><Code>InvalidPart</Code>"], [200, "<Other><Code>InvalidPart</Code></Other>"],
    [400, "<Other><Code>InvalidPart</Code></Error>"],
    [200, "<CompleteMultipartUploadResult>"], [400, "<CompleteMultipartUploadResult/>"],
  ] as const)("keeps other store failures separate (%i %s)", async (status, body) => {
    const store = await fakeStore((_, res) => void res.writeHead(status).end(body));
    const urls = new S3PresignedUrlGenerator(store.client);
    const error = await urls.completeMultipartUpload("a", "id", []).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).not.toBe("InvalidPartsError");
    expect(error.message).not.toContain("it broke");
  });

  test("a transport error is rethrown unchanged", async () => {
    const { client } = await fakeStore((_, res) => void res.end());
    const failure = Object.assign(new Error("timeout"), { status: 400, code: "InvalidPart" });
    vi.spyOn(client, "sendForText").mockRejectedValueOnce(failure);
    await expect(new S3PresignedUrlGenerator(client).completeMultipartUpload("a", "id", [])).rejects.toBe(failure);
  });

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
