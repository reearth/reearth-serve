// Storage quotas on writes through the S3 API and on imports, through the
// real routes and SQLite stores (ADR-004).
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { S3_HOST, S3_REGION, signS3, type S3Key } from "../../adapters/memory/s3-fixture";
import { testKeyRing } from "../../adapters/memory/key-ring";
import { upstreamServer, type UpstreamServer } from "../../adapters/memory/upstream-fixture";
import { createApp } from "../../core/app";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { issueAccessKey } from "../../core/compat/access-key";
import { runImports } from "../../core/compat/import";
import type { BucketName, ObjectKey } from "../../core/compat/model";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const media = "media" as BucketName;
const md5 = (text: string) => createHash("md5").update(text).digest("hex");
const REFUSED = [403, "QuotaExceeded"];

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let key: S3Key;

async function s3(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
  const request = await signS3(key, method, path, { headers, body });
  request.headers.set("Host", S3_HOST);
  const res = await app.fetch(request);
  const text = await res.text();
  return { status: res.status, text, outcome: [res.status, /<Code>(.*?)<\/Code>/.exec(text)?.[1] ?? null] };
}
const put = (name: string, size: number) => s3("PUT", `/media/${name}`, "a".repeat(size));
const remove = (name: string) => s3("DELETE", `/media/${name}`);
const stored = async (prefix = "") => (await runtime.deps.storage.list(prefix)).keys.sort();
const usage = async () => {
  const counter = await runtime.deps.storageUsage.get("project:p1");
  return counter && [counter.totalSize, counter.assetCount];
};

async function begin(name: string) {
  const begun = await s3("POST", `/media/${name}?uploads=`);
  const id = /<UploadId>(.*?)<\/UploadId>/.exec(begun.text)?.[1];
  const target = `/media/${name}?uploadId=${id}`;
  return {
    begun,
    part: (number: number, text: string) => s3("PUT", `${target}&partNumber=${number}`, text),
    copy: (number: number, source: string) => s3("PUT", `${target}&partNumber=${number}`, undefined, { "x-amz-copy-source": source }),
    complete: (...parts: string[]) => s3("POST", target, `<CompleteMultipartUpload>${
      parts.map((text, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>"${md5(text)}"</ETag></Part>`).join("")
    }</CompleteMultipartUpload>`),
  };
}

beforeEach(async () => {
  runtime = buildNodeRuntime({
    BASE_URL: "https://serve.example.test", COMPAT_S3_HOST: S3_HOST, COMPAT_S3_REGION: S3_REGION, COMPAT_SECRET_KEYS: testKeyRing("a"),
    STORAGE_QUOTA_PROJECT_BYTES: "100",
  });
  const { deps } = runtime;
  app = createApp(deps);
  await deps.projects.save({ id: "p1", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: "w1" });
  await deps.compat.insertBucket({ name: media, projectId: "p1", mount: null, createdAt: 1, defaultObjectAccess: "restricted", upstream: null });
  const issued = await issueAccessKey({ projectId: "p1", bucket: media, role: "editor", label: null, createdBy: "u1", now: Date.now() }, deps.compatS3!.secrets);
  await deps.compat.accessKeys.insert(issued.key);
  key = { accessKeyId: issued.key.id, secretAccessKey: issued.secretAccessKey };
});
afterEach(() => vi.restoreAllMocks());

describe("the S3 API against a project quota of 100 bytes", () => {
  test("a new object, an overwrite and a copy over it are refused before anything is stored", async () => {
    expect((await put("a.txt", 60)).status).toBe(200);
    const store = vi.spyOn(runtime.deps.storage, "put");
    expect((await put("b.txt", 41)).outcome).toEqual(REFUSED);
    expect((await put("a.txt", 41)).outcome).toEqual(REFUSED);
    expect((await s3("PUT", "/media/copy.txt", undefined, { "x-amz-copy-source": "/media/a.txt" })).outcome).toEqual(REFUSED);
    expect(store).not.toHaveBeenCalled();
    expect(await usage()).toEqual([60, 1]);
    expect((await put("b.txt", 40)).status).toBe(200);
  });

  test("writes that pass the early check together cannot pass the limit together", async () => {
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValue();
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => put(`${i}.txt`, 40)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 403, 403, 403]);
    expect(await usage()).toEqual([80, 2]);
  });

  test("a full project gets no multipart upload", async () => {
    await put("a.txt", 100);
    expect((await begin("m.bin")).begun.outcome).toEqual(REFUSED);
  });

  test("a part that does not fit, sent or copied, is refused before it is staged", async () => {
    await put("a.txt", 60);
    const upload = await begin("m.bin");
    const store = vi.spyOn(runtime.deps.storage, "put");
    expect((await upload.part(1, "b".repeat(41))).outcome).toEqual(REFUSED);
    expect((await upload.copy(1, "/media/a.txt")).outcome).toEqual(REFUSED);
    expect(store).not.toHaveBeenCalled();
    expect((await upload.part(1, "b".repeat(40))).status).toBe(200);
  });

  test("parts that fit one by one but not together are refused at the end, and complete once there is room", async () => {
    await put("a.txt", 40);
    const upload = await begin("m.bin");
    const parts = ["b".repeat(35), "c".repeat(35)];
    for (const [i, text] of parts.entries()) expect((await upload.part(i + 1, text)).status).toBe(200);
    const before = await stored("compat-staging/");
    expect((await upload.complete(...parts)).outcome).toEqual(REFUSED);
    expect(await usage()).toEqual([40, 1]);
    expect(await stored("compat-staging/")).toEqual(before);

    expect((await remove("a.txt")).status).toBe(204);
    expect((await upload.complete(...parts)).status).toBe(200);
    expect(await usage()).toEqual([70, 1]);
  });
});

describe("an import into a project with a quota of 100 bytes", () => {
  let server: UpstreamServer;
  beforeAll(async () => { server = await upstreamServer(); });
  afterAll(() => server.close());

  const pass = (at = Date.now()) => runImports(runtime.deps, new SubrequestBudget(100_000), () => at);
  const LATER = 24 * 60 * 60 * 1000;

  beforeEach(async () => {
    server.objects.clear();
    server.requests.length = 0;
    runtime.deps.compatUpstreams = server.upstreams();
    await runtime.deps.compat.updateBucket("p1", media, { upstream: "old" });
    server.put("big.bin", "b".repeat(50));
    await put("a.txt", 60);
    await runtime.deps.compat.imports.enqueue(media, ["big.bin" as ObjectKey], Date.now(), true);
  });

  test("asks only for the size of what does not fit, and copies it once there is room", async () => {
    expect(await pass()).toMatchObject({ done: 0, retried: 1 });
    expect(server.requests.map((r) => r.method)).toEqual(["HEAD"]);
    expect(await usage()).toEqual([60, 1]);
    await remove("a.txt");
    expect(await pass(Date.now() + LATER)).toMatchObject({ done: 1 });
    expect(await usage()).toEqual([50, 1]);
  });

  test("whose room went away during the copy is tried again and leaves nothing bound", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValue();
    expect(await pass()).toMatchObject({ done: 0, retried: 1, interrupted: 0 });
    expect(await runtime.deps.compat.findBinding(media, "big.bin" as ObjectKey)).toBeNull();
    expect(await usage()).toEqual([60, 1]);
  });
});
