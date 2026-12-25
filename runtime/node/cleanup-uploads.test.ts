// What the scheduled run does with uploads that have no row yet (ADR-000):
// it leaves one alone while it can still finish, and deletes what one that
// never finishes has stored.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { testKeyRing } from "../../adapters/memory/key-ring";
import { S3_HOST, S3_REGION, signS3, type S3Key } from "../../adapters/memory/s3-fixture";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { issueAccessKey } from "../../core/compat/access-key";
import type { BucketName } from "../../core/compat/model";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const media = "media" as BucketName;

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let session: Record<string, string>;
let key: S3Key;

async function start(blobs: string) {
  runtime = buildNodeRuntime({
    BASE_URL: "https://serve.example.test", ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true", BLOB_STORAGE_ENABLED: blobs,
    COMPAT_S3_HOST: S3_HOST, COMPAT_S3_REGION: S3_REGION, COMPAT_SECRET_KEYS: testKeyRing("a"),
  });
  const { deps } = runtime;
  deps.presignedUrls = {
    generatePutUrl: async () => ({ url: "http://storage.invalid/put", headers: {} }),
    createMultipartUpload: async () => "mpu",
    generateUploadPartUrl: async () => "http://storage.invalid/part",
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
  };
  app = createApp(deps);
  await deps.projects.save({ id: "p1", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: "w1" });
  await deps.compat.insertBucket({ name: media, projectId: "p1", mount: null, createdAt: 1, defaultObjectAccess: "restricted", upstream: null });
  const issued = await issueAccessKey({ projectId: "p1", bucket: media, role: "editor", label: null, createdBy: "u1", now: Date.now() }, deps.compatS3!.secrets);
  await deps.compat.accessKeys.insert(issued.key);
  key = { accessKeyId: issued.key.id, secretAccessKey: issued.secretAccessKey };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  session = {};
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const tick = () => handleScheduled(runtime.deps);
const keys = async () => (await runtime.deps.storage.list("")).keys;

async function api(method: string, path: string, body?: string) {
  const res = await app.fetch(new Request(`https://serve.example.test/api/v1${path}`, { method, body, headers: { ...session, "Content-Type": "application/json" } }));
  if (res.headers.get("X-Session-Id")) session = { "X-Session-Id": res.headers.get("X-Session-Id")! };
  return res;
}
const sha256Hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
async function presigned(): Promise<string> {
  const res = await api("POST", "/assets/uploads", JSON.stringify({ filename: "p.bin", size: 3, sha256: await sha256Hex("abc") }));
  expect(res.status).toBe(201);
  const { uploadId } = await res.json() as { uploadId: string };
  await runtime.deps.storage.put(`assets/${uploadId}/p.bin`, new Blob(["abc"]).stream(), "application/octet-stream", 3);
  return uploadId;
}
async function s3(method: string, path: string, body?: string) {
  const request = await signS3(key, method, path, { body, signedAt: Date.now() });
  request.headers.set("Host", S3_HOST);
  return app.fetch(request);
}
async function multipart() {
  const begun = await (await s3("POST", "/media/m.bin?uploads=")).text();
  const target = `/media/m.bin?uploadId=${/<UploadId>(.*?)<\/UploadId>/.exec(begun)![1]}`;
  const part = await s3("PUT", `${target}&partNumber=1`, "part one");
  expect(part.status).toBe(200);
  return { target, etag: part.headers.get("ETag")! };
}

describe.each(["false", "true"])("with storage by hash %s", (blobs) => {
  beforeEach(() => start(blobs));

  test("a presigned upload still completes after a run, and one that never does leaves nothing", async () => {
    const done = await presigned();
    const abandoned = await presigned();
    await tick();
    expect((await api("POST", `/assets/uploads/${done}/complete`, "{}")).status).toBe(201);
    await runtime.deps.metadata.update(done, { expiresAt: 0 });

    for (let i = 0; i < 4; i++) { later(DAY); await tick(); }
    expect(await keys()).toEqual([`assets/${done}/p.bin`]);
    expect(await runtime.deps.metadata.find(abandoned)).toBeNull();
  });

  test("the parts of an S3 upload are kept until its session expires, and then deleted", async () => {
    const { target, etag } = await multipart();
    for (let i = 0; i < 3; i++) { later(2 * DAY); await tick(); }
    expect(await keys()).toHaveLength(1);
    const done = await s3("POST", target, `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag}</ETag></Part></CompleteMultipartUpload>`);
    expect(done.status).toBe(200);
    for (let i = 0; i < 3; i++) { later(2 * DAY); await tick(); }
    expect(await (await s3("GET", "/media/m.bin")).text()).toBe("part one");
    expect(await keys()).toHaveLength(1);
  });

  test("the parts of an S3 upload that never completes are deleted once its session has expired", async () => {
    await multipart();
    for (let i = 0; i < 3; i++) { later(4 * DAY); await tick(); }
    expect(await keys()).toEqual([]);
  });
});
