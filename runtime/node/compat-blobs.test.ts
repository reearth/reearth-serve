import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { S3, S3_HOST, S3_REGION, signS3, type S3Key } from "../../adapters/memory/s3-fixture";
import { testKeyRing } from "../../adapters/memory/key-ring";
import { createApp } from "../../core/app";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { issueAccessKey } from "../../core/compat/access-key";
import type { BucketName, ObjectKey } from "../../core/compat/model";
import { runImports } from "../../core/compat/import";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import type { SqlClient } from "../../core/sql/port";
import { upstreamServer } from "../../adapters/memory/upstream-fixture";
import { buildNodeRuntime, type NodeRuntime } from "./deps";
import { uploadVersion } from "../../core/asset/usecase";
import { runCron } from "./cron";

const media = "media" as BucketName;
const TEXT = "bytes held as a blob";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const md5 = (text: string) => createHash("md5").update(text).digest("hex");

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let key: S3Key;

async function s3(method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
  const request = await signS3(key, method, path, { headers, body });
  request.headers.set("Host", S3_HOST);
  return app.fetch(request);
}

const assetOf = async (name: string) => {
  const binding = await runtime.deps.compat.findBinding(media, name as ObjectKey);
  return binding?.kind === "object" ? binding.assetId : null;
};

/** An object whose live version a declared upload stored as a blob. Answers the blob's key. */
async function blobObject(name: string, text: string): Promise<string> {
  expect((await s3("PUT", `/media/${name}`, "first")).status).toBe(200);
  const assetId = (await assetOf(name))!;
  const { deps } = runtime;
  const version = await uploadVersion(deps.metadata, deps.writes, deps.storage, assetId, {
    name, type: "text/plain", size: text.length, body: new Blob([text]).stream(), sha256: sha256(text),
  }, deps.baseUrl, { blob: { refs: deps.blobRefs, scope: "w1" } });
  expect(version?.version.blobKey).toMatch(/^blobs\//);
  return version!.version.blobKey!;
}

async function deleteAndSweep(name: string, blobKey: string) {
  expect((await s3("DELETE", `/media/${name}`)).status).toBe(204);
  await runCron(runtime);
  vi.setSystemTime(Date.now() + 2 * BLOB_GRACE_MS);
  for (let i = 0; i < 3 && await runtime.deps.storage.head(blobKey); i++) await runCron(runtime);
  expect(await runtime.deps.storage.head(blobKey)).toBeNull();
  expect((await s3("GET", `/media/${name}`)).status).toBe(404);
}

async function expectRead(name: string, text: string) {
  const res = await s3("GET", `/media/${name}`);
  expect([res.status, await res.text()]).toEqual([200, text]);
}

afterEach(() => vi.useRealTimers());

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  runtime = buildNodeRuntime({
    BASE_URL: "https://serve.example.test", COMPAT_S3_HOST: S3_HOST, COMPAT_S3_REGION: S3_REGION, COMPAT_SECRET_KEYS: testKeyRing("a"),
  });
  const { deps } = runtime;
  app = createApp(deps);
  await deps.projects.save({ id: "p1", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: "w1" });
  await deps.compat.insertBucket({ name: media, projectId: "p1", mount: null, createdAt: 1, defaultObjectAccess: "restricted", upstream: null });
  const issued = await issueAccessKey({ projectId: "p1", bucket: media, role: "editor", label: null, createdBy: "u1", now: Date.now() }, deps.compatS3!.secrets);
  await deps.compat.accessKeys.insert(issued.key);
  key = { accessKeyId: issued.key.id, secretAccessKey: issued.secretAccessKey };
});

describe(`objects stored as blobs, over ${S3}`, () => {
  test("a copy keeps its bytes after its source is deleted and swept", async () => {
    const blobKey = await blobObject("a.txt", TEXT);
    await expectRead("a.txt", TEXT);
    const copied = await s3("PUT", "/media/copy.txt", undefined, { "x-amz-copy-source": "/media/a.txt" });
    expect([copied.status, await copied.text()]).toEqual([200, expect.stringContaining(md5(TEXT))]);

    await deleteAndSweep("a.txt", blobKey);
    await expectRead("copy.txt", TEXT);
  });

  test("a multipart upload joins a part copied from a blob, replaces a blob, and outlives its source", async () => {
    const blobKey = await blobObject("a.txt", TEXT);
    await blobObject("target.txt", "replaced");
    const begun = await (await s3("POST", "/media/target.txt?uploads=")).text();
    const id = /<UploadId>(.*?)<\/UploadId>/.exec(begun)![1];
    const part = `/media/target.txt?uploadId=${id}&partNumber=`;
    const copied = await s3("PUT", `${part}1`, undefined, { "x-amz-copy-source": "/media/a.txt", "x-amz-copy-source-range": "bytes=0-4" });
    expect(copied.status).toBe(200);
    expect((await s3("PUT", `${part}2`, " and more")).status).toBe(200);
    const listed = [md5("bytes"), md5(" and more")].map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>"${etag}"</ETag></Part>`);
    const done = await s3("POST", `/media/target.txt?uploadId=${id}`, `<CompleteMultipartUpload>${listed.join("")}</CompleteMultipartUpload>`);
    expect([done.status, await done.text()]).toEqual([200, expect.stringContaining(md5("bytes and more"))]);

    await deleteAndSweep("a.txt", blobKey);
    await expectRead("target.txt", "bytes and more");
  });
});

describe("the events of writes over the S3 API", () => {
  const events = async () => {
    const { db } = runtime.deps.eventLog.store as unknown as { db: SqlClient };
    return (await db.execute("SELECT type, actor_type, actor_id FROM events ORDER BY seq")).rows;
  };

  test("name the access key, for a write, an overwrite, a copy, a multipart upload and a delete", async () => {
    await s3("PUT", "/media/a.txt", "one");
    await s3("PUT", "/media/a.txt", "two");
    await s3("PUT", "/media/copy.txt", undefined, { "x-amz-copy-source": "/media/a.txt" });
    const id = /<UploadId>(.*?)<\/UploadId>/.exec(await (await s3("POST", "/media/big.txt?uploads=")).text())![1];
    await s3("PUT", `/media/big.txt?uploadId=${id}&partNumber=1`, "part");
    const done = await s3("POST", `/media/big.txt?uploadId=${id}`,
      `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"${md5("part")}"</ETag></Part></CompleteMultipartUpload>`);
    expect(done.status).toBe(200);
    expect((await s3("DELETE", "/media/a.txt")).status).toBe(204);

    const seen = await events();
    expect(seen.map((e) => e.type)).toEqual(expect.arrayContaining(["asset.created", "asset.version.created", "asset.deleted"]));
    expect(seen.filter((e) => e.type === "asset.created")).toHaveLength(3);
    expect(new Set(seen.map((e) => `${e.actor_type} ${e.actor_id}`))).toEqual(new Set([`service ${key.accessKeyId}`]));
  });

  test("name the system for an import, which nobody asked for with a credential", async () => {
    const server = await upstreamServer();
    try {
      server.put("old.txt", "from upstream");
      const deps = { ...runtime.deps, compatUpstreams: server.upstreams() };
      await deps.compat.updateBucket("p1", media, { upstream: "old" });
      await deps.compat.imports.enqueue(media, ["old.txt" as ObjectKey], Date.now(), false);
      expect(await runImports(deps, new SubrequestBudget(1000))).toMatchObject({ done: 1 });
      expect(await events()).toMatchObject([{ type: "asset.created", actor_type: "system", actor_id: null }]);
    } finally {
      await server.close();
    }
  });

  test("a refused write leaves none", async () => {
    expect((await s3("PUT", "/media/a.txt", "not gzip", { "Content-Encoding": "gzip" })).status).toBe(400);
    expect(await events()).toEqual([]);
  });
});
