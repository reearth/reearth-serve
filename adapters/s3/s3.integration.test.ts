// Runs against a real server; `npm run test:s3` starts one.
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { beforeAll, describe, expect, test } from "vitest";
import { bytes, failingStream, readText, streamOf } from "../contract/bytes";
import { fileStorageContract } from "../contract/file-storage";
import { presignedUrlContract } from "../contract/presigned";
import { S3Client, type S3ClientOptions } from "./client";
import { parseS3Config } from "./config";
import { S3Error } from "./error";
import { S3PresignedUrlGenerator } from "./presigned";
import { S3FileStorage } from "./storage";

const MIB = 1024 * 1024;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run this suite with npm run test:s3`);
  return value;
}

const env = {
  OBJECT_STORE_ENDPOINT: required("S3_TEST_ENDPOINT"),
  OBJECT_STORE_ACCESS_KEY_ID: required("S3_TEST_ACCESS_KEY_ID"),
  OBJECT_STORE_SECRET_ACCESS_KEY: required("S3_TEST_SECRET_ACCESS_KEY"),
  OBJECT_STORE_REGION: required("S3_TEST_REGION"),
  OBJECT_STORE_BUCKET: `serve-test-${crypto.randomUUID()}`,
};

function client(overrides: Partial<typeof env> = {}, options?: S3ClientOptions): S3Client {
  const config = parseS3Config({ ...env, ...overrides });
  if (!config) throw new Error("the test configuration is empty");
  return new S3Client(config, options);
}

const storage = new S3FileStorage(client());
const inParts = new S3FileStorage(client(), { maxSinglePutBytes: 6 * MIB, partBytes: 5 * MIB });
const generator = new S3PresignedUrlGenerator(client());
const unique = () => `s3/${crypto.randomUUID()}`;

beforeAll(async () => {
  await client().sendForHeaders({ operation: "CreateBucket", method: "PUT", path: "bucket" });
});

fileStorageContract(() => storage);
presignedUrlContract(() => ({ generator, storage, partBytes: 5 * MIB }));

describe("multipart upload of a large body", () => {
  const size = 12 * MIB + 5;
  const pattern = () => Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 12)) & 0xff);
  const chunked = (data: Uint8Array, chunkBytes = 700_001) =>
    Array.from({ length: Math.ceil(data.byteLength / chunkBytes) }, (_, i) =>
      data.subarray(i * chunkBytes, (i + 1) * chunkBytes),
    );

  test("reads back byte for byte with its metadata", async () => {
    const key = unique();
    const data = pattern();
    await inParts.put(key, streamOf(...chunked(data)), "model/gltf-binary", size, { contentEncoding: "gzip" });
    const file = await storage.get(key);
    expect(file).toMatchObject({ size, contentType: "model/gltf-binary", contentEncoding: "gzip" });
    const stored = new Uint8Array(await new Response(file!.body).arrayBuffer());
    expect(Buffer.compare(stored, data)).toBe(0);
  });

  test.each([
    { name: "too long", declared: size - 1 },
    { name: "too short", declared: size + 1 },
  ])("a body that is $name stores nothing", async ({ declared }) => {
    const key = unique();
    const body = streamOf(...chunked(pattern()));
    await expect(inParts.put(key, body, "text/plain", declared)).rejects.toThrow("declared Content-Length");
    expect(await storage.head(key)).toBeNull();
  });

  test("a body that fails in a later part stores nothing", async () => {
    const key = unique();
    const error = new Error("the client went away");
    const body = failingStream(error, ...chunked(pattern()).slice(0, 10));
    await expect(inParts.put(key, body, "text/plain", size)).rejects.toBe(error);
    expect(await storage.head(key)).toBeNull();
  });
});

describe("a reader that pauses", () => {
  const idleMs = 50;
  const patient = new S3FileStorage(client({}, { idleMs }));
  const data = Uint8Array.from({ length: 12 * MIB }, (_, i) => (i * 31 + (i >> 12)) & 0xff);

  test("still gets every byte, whole and in part", async () => {
    const key = unique();
    await storage.put(key, streamOf(data), "text/plain", data.byteLength, { contentEncoding: "gzip" });
    for (const range of [undefined, { offset: 7, length: 11 * MIB }]) {
      const chunks: Uint8Array[] = [];
      const reader = (await patient.get(key, range))!.body.getReader();
      for (let i = 0; ; i++) {
        if (i === 0 || i === 2) await sleep(idleMs * 3);
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const expected = range ? data.subarray(7, 7 + 11 * MIB) : data;
      expect(Buffer.compare(Buffer.concat(chunks), expected)).toBe(0);
    }
  });

  test("gets an error, not a mixture, when the object was replaced", async () => {
    const key = unique();
    await storage.put(key, streamOf(data), "text/plain", data.byteLength);
    const file = await patient.get(key);
    await sleep(idleMs * 3);
    await storage.put(key, streamOf(new Uint8Array(data.byteLength)), "text/plain", data.byteLength);
    const received = readText(file!.body).then((text) => text.length);
    await expect(received).rejects.toMatchObject({ name: "S3Error", status: 412 });
  });
});

describe("presigned URLs", () => {
  const put = (url: string, contentType: string) =>
    fetch(url, { method: "PUT", headers: { "Content-Type": contentType }, body: bytes("hi") });

  test("an expired URL is refused", async () => {
    const key = unique();
    const anHourAgo = new Date(Date.now() - 3_600_000);
    const earlier = new S3PresignedUrlGenerator(client({}, { now: () => anHourAgo }));
    expect((await put((await earlier.generatePutUrl(key, "text/plain", 3599)).url, "text/plain")).status).toBe(403);
    expect((await put((await earlier.generatePutUrl(key, "text/plain", 7200)).url, "text/plain")).status).toBe(200);
  });

  test("a URL works only for its key, method and content type", async () => {
    const key = unique();
    const { url } = await generator.generatePutUrl(key, "text/plain", 60);
    expect((await put(url, "text/html")).status).toBe(403);
    expect((await put(url.replace(key, `${key}-other`), "text/plain")).status).toBe(403);
    expect((await fetch(url, { headers: { "Content-Type": "text/plain" } })).status).toBe(403);
    expect(await storage.head(key)).toBeNull();
    expect((await put(url, "text/plain")).status).toBe(200);
  });

  test("a part URL works only for its part number", async () => {
    const key = unique();
    const uploadId = await generator.createMultipartUpload(key, "text/plain");
    const url = await generator.generateUploadPartUrl(key, uploadId, 1, 60);
    const other = url.replace("partNumber=1", "partNumber=2");
    expect(other).not.toBe(url);
    expect((await fetch(other, { method: "PUT", body: bytes("x") })).status).toBe(403);
    await generator.abortMultipartUpload(key, uploadId);
    await generator.abortMultipartUpload(key, uploadId);
  });
});

describe("failures", () => {
  test("a segment longer than the store allows reads as missing", async () => {
    const key = `${unique()}/${"a".repeat(300)}`;
    expect(await storage.get(key)).toBeNull();
    expect(await storage.head(key)).toBeNull();
  });

  test("a missing bucket is an error", async () => {
    const elsewhere = new S3FileStorage(client({ OBJECT_STORE_BUCKET: `absent-${crypto.randomUUID()}` }));
    await expect(elsewhere.get("a")).rejects.toMatchObject({ status: 404, code: "NoSuchBucket" });
    await expect(elsewhere.put("a", streamOf(bytes("x")), "text/plain", 1)).rejects.toMatchObject({ status: 404 });
  });

  test("a wrong secret is refused everywhere, and no error repeats a credential", async () => {
    const wrongSecret = `wrong-${crypto.randomUUID()}`;
    const denied = client({ OBJECT_STORE_SECRET_ACCESS_KEY: wrongSecret });
    const refused = new S3FileStorage(denied);
    const attempts = [
      refused.get("private-name"),
      refused.head("private-name"),
      refused.list("private-name"),
      refused.delete("private-name"),
      refused.put("private-name", streamOf(bytes("x")), "text/plain", 1),
      new S3PresignedUrlGenerator(denied).createMultipartUpload("private-name", "text/plain"),
    ];
    for (const result of await Promise.allSettled(attempts)) {
      if (result.status === "fulfilled") throw new Error("a call with the wrong secret succeeded");
      expect(result.reason).toMatchObject({ name: "S3Error", status: 403 });
      const shown = inspect(result.reason, { depth: 10, showHidden: true });
      for (const secret of [env.OBJECT_STORE_ACCESS_KEY_ID, wrongSecret, "private-name", "AWS4-HMAC"]) {
        expect(shown).not.toContain(secret);
      }
    }
  });

  test("a refusal in the middle of a large upload is reported without credentials", async () => {
    const refused = new S3FileStorage(client({ OBJECT_STORE_SECRET_ACCESS_KEY: "wrong" }));
    const big = streamOf(...Array.from({ length: 64 }, () => new Uint8Array(MIB)));
    const error = await refused.put("private-name", big, "text/plain", 64 * MIB).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "S3Error", operation: "PutObject" });
    // The server hangs up without reading the rest, and the reset can overtake its 403.
    expect([403, null]).toContain(error instanceof S3Error && error.status);
    expect(inspect(error, { showHidden: true })).not.toContain(env.OBJECT_STORE_ACCESS_KEY_ID);
  });

  test("text survives a round trip through a key the store must escape", async () => {
    const key = `${unique()}/a&amp;b+c d%20e.txt`;
    await storage.put(key, streamOf(bytes("ok")), "text/plain", 2);
    expect((await storage.list(key)).keys).toEqual([key]);
    expect(await readText((await storage.get(key))!.body)).toBe("ok");
  });
});
