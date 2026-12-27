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

const endless = (cancelled: () => void) => new ReadableStream<Uint8Array>({
  pull(controller) { controller.enqueue(new Uint8Array(1)); },
  cancel: cancelled,
});

async function begin(name: string) {
  const begun = await s3("POST", `/media/${name}?uploads=`);
  const id = /<UploadId>(.*?)<\/UploadId>/.exec(begun.text)?.[1];
  const target = `/media/${name}?uploadId=${id}`;
  return {
    begun,
    abort: () => s3("DELETE", target),
    partPath: (number: number) => `${target}&partNumber=${number}`,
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
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValue(null);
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

  test("a refused copy of an object or a part closes the source it opened", async () => {
    await put("a.txt", 60);
    const upload = await begin("m.bin");
    const cancelled = vi.fn();
    const get = runtime.deps.storage.get.bind(runtime.deps.storage);
    const opened = vi.spyOn(runtime.deps.storage, "get").mockImplementation(async (...args) => {
      const file = await get(...args);
      return file && { ...file, body: endless(cancelled) };
    });
    expect((await s3("PUT", "/media/copy.txt", undefined, { "x-amz-copy-source": "/media/a.txt" })).outcome).toEqual(REFUSED);
    expect([opened.mock.calls.length, cancelled.mock.calls.length]).toEqual([1, 1]);
    expect((await upload.copy(1, "/media/a.txt")).outcome).toEqual(REFUSED);
    expect([opened.mock.calls.length, cancelled.mock.calls.length]).toEqual([2, 2]);
  });

  test("a refused object or part closes the request's body", async () => {
    await put("a.txt", 60);
    const upload = await begin("m.bin");
    for (const path of ["/media/b.txt", upload.partPath(1)]) {
      const cancelled = vi.fn();
      const signed = await signS3(key, "PUT", path, { body: "b".repeat(41) });
      const headers = new Headers(signed.headers);
      headers.set("Host", S3_HOST);
      headers.set("Content-Length", "41");
      const res = await app.fetch(new Request(signed.url, { method: "PUT", headers, body: endless(cancelled), duplex: "half" } as RequestInit));
      expect(res.status, path).toBe(403);
      expect(await res.text()).toContain("<Code>QuotaExceeded</Code>");
      expect(cancelled, path).toHaveBeenCalledTimes(1);
    }
  });

  test("an upload whose room went away is refused at the end, and completes once there is room", async () => {
    const upload = await begin("m.bin");
    const parts = ["b".repeat(35), "c".repeat(35)];
    for (const [i, text] of parts.entries()) expect((await upload.part(i + 1, text)).status).toBe(200);
    // As when the quota is lowered, or a recount corrects a counter.
    await runtime.deps.storageUsage.increment("project:p1", 40, 0);
    const before = await stored("compat-staging/");
    const store = vi.spyOn(runtime.deps.storage, "put");
    expect((await upload.complete(...parts)).outcome).toEqual(REFUSED);
    expect(store).not.toHaveBeenCalled();
    // Refused by the write itself, after its bytes were copied: the next tries copy nothing.
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValueOnce(null);
    for (let i = 0; i < 3; i++) expect((await upload.complete(...parts)).outcome).toEqual(REFUSED);
    expect(store).toHaveBeenCalledTimes(1);
    expect(await usage()).toEqual([40, 0]);
    expect(await stored("compat-staging/")).toEqual(before);

    await runtime.deps.storageUsage.decrement("project:p1", 40, 0);
    expect((await upload.complete(...parts)).status).toBe(200);
    expect(await usage()).toEqual([70, 1]);
  });
});

describe("what unfinished multipart uploads hold of a project quota of 100 bytes", () => {
  test("the parts of one upload count together, and a refused part leaves no bytes", async () => {
    const upload = await begin("m.bin");
    expect((await upload.part(1, "b".repeat(60))).status).toBe(200);
    const before = await stored("compat-staging/");
    const store = vi.spyOn(runtime.deps.storage, "put");
    expect((await upload.part(2, "b".repeat(41))).outcome).toEqual(REFUSED);
    expect(store).not.toHaveBeenCalled();
    expect(await stored("compat-staging/")).toEqual(before);
    expect((await upload.part(2, "b".repeat(40))).status).toBe(200);
    // A part sent again takes the place of the first.
    expect((await upload.part(1, "c".repeat(60))).status).toBe(200);
    expect((await upload.complete("c".repeat(60), "b".repeat(40))).status).toBe(200);
    expect(await usage()).toEqual([100, 1]);
  });

  test("parts that pass the early check together cannot pass the limit together", async () => {
    const uploads = await Promise.all(Array.from({ length: 5 }, (_, i) => begin(`${i}.bin`)));
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValue(null);
    const results = await Promise.all(uploads.map((upload) => upload.part(1, "b".repeat(40))));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 403, 403, 403]);
    expect(await stored("compat-staging/")).toHaveLength(2);
  });

  test("another upload, an object and a copy find only what is left, until the upload is aborted", async () => {
    await put("a.txt", 20);
    const upload = await begin("m.bin");
    await upload.part(1, "b".repeat(70));
    const other = await begin("n.bin");
    expect((await other.part(1, "b".repeat(11))).outcome).toEqual(REFUSED);
    expect((await put("b.txt", 11)).outcome).toEqual(REFUSED);
    expect((await s3("PUT", "/media/copy.txt", undefined, { "x-amz-copy-source": "/media/a.txt" })).outcome).toEqual(REFUSED);
    // Also when the early check had still found room.
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValueOnce(null);
    expect((await put("b.txt", 11)).outcome).toEqual(REFUSED);
    expect((await put("b.txt", 10)).status).toBe(200);

    expect((await upload.abort()).status).toBe(204);
    expect((await put("c.txt", 70)).status).toBe(200);
  });

  test("a part for an upload that has just ended is told so, not that there is no room", async () => {
    const upload = await begin("m.bin");
    await upload.part(1, "b".repeat(70));
    const admit = runtime.deps.storageUsage.admit.bind(runtime.deps.storageUsage);
    vi.spyOn(runtime.deps.storageUsage, "admit").mockImplementationOnce(async (...args) => {
      expect((await upload.complete("b".repeat(70))).status).toBe(200);
      return admit(...args);
    });
    expect((await upload.part(2, "b".repeat(20))).outcome).toEqual([404, "NoSuchUpload"]);
    expect(await stored("compat-staging/")).toEqual([]);
  });

  test("a finished upload holds nothing more", async () => {
    const upload = await begin("m.bin");
    await upload.part(1, "b".repeat(50));
    expect((await upload.complete("b".repeat(50))).status).toBe(200);
    expect((await put("a.txt", 50)).status).toBe(200);
    expect(await usage()).toEqual([100, 2]);
  });
});

describe("a second request that finishes an upload which the first one just finished", () => {
  // The first uses most of the quota, so the counter has no room left for the second.
  const text = "b".repeat(60);

  test.each(["open", "committing"])("gets the object, not a refusal (read while %s)", async (state) => {
    const upload = await begin("m.bin");
    await upload.part(1, text);
    if (state === "committing") {
      vi.spyOn(runtime.deps.storage, "put").mockRejectedValueOnce(new Error("store is down"));
      expect((await upload.complete(text)).status).toBeGreaterThanOrEqual(500);
    }
    const { compat } = runtime.deps;
    const find = compat.findUpload.bind(compat);
    let first = 0;
    vi.spyOn(compat, "findUpload").mockImplementationOnce(async (id) => {
      const session = await find(id);
      expect(session?.phase.state).toBe(state);
      first = (await upload.complete(text)).status;
      return session;
    });
    expect((await upload.complete(text)).status).toBe(200);
    expect(first).toBe(200);
    expect(await usage()).toEqual([60, 1]);
  });

  test("is asked to wait while the first is still at it", async () => {
    const upload = await begin("m.bin");
    await upload.part(1, text);
    const store = runtime.deps.storage.put.bind(runtime.deps.storage);
    let second = 0;
    vi.spyOn(runtime.deps.storage, "put").mockImplementationOnce(async (...args) => {
      const full = vi.spyOn(runtime.deps.storageUsage, "admit").mockRejectedValue(new Error("asked for room"));
      second = (await upload.complete(text)).status;
      full.mockRestore();
      return store(...args);
    });
    expect((await upload.complete(text)).status).toBe(200);
    expect(second).toBe(503);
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
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValue(null);
    expect(await pass()).toMatchObject({ done: 0, retried: 1, interrupted: 0 });
    expect(await runtime.deps.compat.findBinding(media, "big.bin" as ObjectKey)).toBeNull();
    expect(await usage()).toEqual([60, 1]);
  });
});
