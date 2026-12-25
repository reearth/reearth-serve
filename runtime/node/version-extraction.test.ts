// Version extraction jobs end to end through the real routes, cron and SQLite
// stores (ADR-005 amendment 2026-11-05, eukarya-inc/compliance#258 REL-09).
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { drainPendingCleanups, SubrequestBudget } from "../../core/cleanup/usecase";
import type { ExtractionMessage } from "../../core/extraction/handler";
import { writeZip } from "../../adapters/memory/zip";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let sessionId: string;
let assetId: string;
let versionId: string;
let versionJobId: string;

async function post(path: string, body: BodyInit, headers: Record<string, string>): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, { method: "POST", body, headers }));
}

function upload(path: string, filename: string, bytes = new TextEncoder().encode(`archive ${filename}`)): Promise<Response> {
  return post(path, bytes, {
    "Content-Type": "application/zip",
    "Content-Length": String(bytes.byteLength),
    "X-Filename": filename,
    ...(sessionId && { "X-Session-Id": sessionId }),
  });
}

function postStatus(jobId: string, body: object): Promise<Response> {
  return post(`/api/internal/jobs/${jobId}/status`, JSON.stringify(body), {
    "Content-Type": "application/json",
    Authorization: `Bearer ${SECRET}`,
  });
}

async function drainQueue(): Promise<ExtractionMessage[]> {
  const messages = await runtime.extractionQueue.receive();
  for (const m of messages) m.ack();
  await runtime.extractionQueue.flush();
  return messages.map((m) => m.body as ExtractionMessage);
}

const seedFile = (key: string) => runtime.deps.storage.put(key, new Response("x").body!, "text/plain", 1);

const statusOf = async (path: string) =>
  (await app.fetch(new Request(`http://localhost/files/${assetId}/${path}`))).status;

beforeEach(async () => {
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  app = createApp(runtime.deps);
  sessionId = "";

  const root = await upload("/api/v1/assets", "root.zip");
  expect(root.status).toBe(201);
  sessionId = root.headers.get("X-Session-Id")!;
  assetId = ((await root.json()) as { asset: { id: string } }).asset.id;

  await uploadVersion();
});

async function uploadVersion(bytes?: Uint8Array<ArrayBuffer>): Promise<void> {
  const v = await upload(`/api/v1/assets/${assetId}`, "v2.zip", bytes);
  expect(v.status).toBe(201);
  const { version } = (await v.json()) as { version: { id: string; jobId: string } };
  versionId = version.id;
  versionJobId = version.jobId;
  expect(versionJobId).not.toBe(assetId);
  await drainQueue();
}

const readableZip = () => new Uint8Array(writeZip([{ name: "kept.txt", data: new TextEncoder().encode("x") }]));

const versionMessage = () => ({
  jobId: versionJobId,
  assetId,
  versionId,
  archiveKey: `assets/${assetId}/v/${versionId}/v2.zip`,
  archiveFilename: "v2.zip",
  archiveFormat: "zip",
});

describe("version extraction jobs", () => {
  test("the upload enqueues the version's job and archive", async () => {
    await upload(`/api/v1/assets/${assetId}`, "v3.zip");
    const [message] = await drainQueue();
    expect(message).toMatchObject({ assetId, archiveFilename: "v3.zip" });
    expect(message.jobId).toBeDefined();
    expect(message.jobId).not.toBe(assetId);
  });

  test("/jobs/:id/retry re-enqueues the version's archive, not the asset's", async () => {
    const res = await post(`/api/v1/jobs/${versionJobId}/retry`, "", { "X-Session-Id": sessionId });
    expect(res.status).toBe(200);
    expect(await drainQueue()).toEqual([versionMessage()]);
  });

  test("the cron re-enqueues a stuck version job with its own archive", async () => {
    runtime.deps.extractionStuckThresholdMs = -1000;
    const rootJob = (await runtime.deps.jobs.find(assetId))!;
    await runtime.deps.jobs.save({ ...rootJob, status: "completed" });

    await handleScheduled(runtime.deps);

    expect(await drainQueue()).toEqual([versionMessage()]);
  });

  test("status callbacks for a version job update the version, not the asset", async () => {
    expect((await postStatus(versionJobId, { status: "running" })).status).toBe(200);
    expect((await runtime.deps.versions.find(versionId))!.status).toBe("extracting");

    expect((await postStatus(versionJobId, { status: "completed", fileCount: 2, extractedSize: 9 })).status).toBe(200);
    const version = (await runtime.deps.versions.find(versionId))!;
    expect(version).toMatchObject({ status: "ready", fileCount: 2, extractedSize: 9 });

    const asset = (await runtime.deps.metadata.find(assetId))!;
    expect(asset.status).toBe("pending");
    expect(asset.fileCount).toBeUndefined();
  });

  test("a version's report keeps what the asset's own report wrote while it was handled", async () => {
    const { deps } = runtime;
    const asset = (await deps.metadata.find(assetId))!;
    const hosting = { headers: [], redirects: [], warnings: ["kept"] };
    const find = deps.versions.find.bind(deps.versions);
    vi.spyOn(deps.versions, "find").mockImplementationOnce(async (id) => {
      const job = (await deps.jobs.find(assetId))!;
      await deps.writes.saveJob({ job: { ...job, status: "completed" }, asset: { ...asset, status: "ready", fileCount: 1, hosting } });
      return find(id);
    });
    await postStatus(versionJobId, { status: "running" });
    const after = (await deps.metadata.find(assetId))!;
    expect(after).toMatchObject({ status: "ready", fileCount: 1, hosting });
    expect(after.expiresAt).toBeGreaterThan(asset.expiresAt);
  });

  test("a version is never ready without its site rules", async () => {
    await post(`/api/v1/assets/${assetId}`, "tar", {
      "Content-Type": "application/x-tar", "Content-Length": "3", "X-Filename": "site.tar", "X-Session-Id": sessionId,
    });
    const [{ jobId, versionId: id }] = await drainQueue();
    const rules = "/a /b 301";
    await runtime.deps.storage.put(`assets/${assetId}/v/${id}/files/_redirects`, new Response(rules).body!, "text/plain", rules.length);
    const saved: unknown[] = [];
    const saveJob = runtime.deps.writes.saveJob.bind(runtime.deps.writes);
    vi.spyOn(runtime.deps.writes, "saveJob").mockImplementation(async (input) => {
      await saveJob(input);
      saved.push(await runtime.deps.versions.find(id!));
    });
    await postStatus(jobId, { status: "completed", fileCount: 1 });
    expect(saved).toMatchObject([{ status: "ready", hosting: { redirects: [expect.anything()] } }]);
  });

  test.each(["the version cannot be read", "the rows cannot be written"])("a version keeps its site rules when %s", async (failure) => {
    const rules = "/a /b 301";
    await runtime.deps.storage.put(`assets/${assetId}/v/${versionId}/files/_redirects`, new Response(rules).body!, "text/plain", rules.length);
    const lost = failure.startsWith("the version")
      ? vi.spyOn(runtime.deps.versions, "find")
      : vi.spyOn(runtime.deps.writes, "saveJob");
    lost.mockRejectedValueOnce(new Error("database unavailable"));
    expect((await postStatus(versionJobId, { status: "completed", fileCount: 1 })).status).toBe(200);
    expect(await runtime.deps.versions.find(versionId)).toMatchObject({ hosting: { redirects: [expect.anything()] } });
  });

  test("a version's completion is not saved while its site rules cannot be", async () => {
    const rules = "/a /b 301";
    await runtime.deps.storage.put(`assets/${assetId}/v/${versionId}/files/_redirects`, new Response(rules).body!, "text/plain", rules.length);
    vi.spyOn(runtime.deps.writes, "saveJob").mockRejectedValueOnce(new Error("database unavailable"));
    vi.spyOn(runtime.deps.versions, "update").mockRejectedValueOnce(new Error("database unavailable"));
    expect((await postStatus(versionJobId, { status: "completed", fileCount: 1 })).status).toBe(500);
    expect((await runtime.deps.jobs.find(versionJobId))!.status).not.toBe("completed");
  });

  test("the cron restores an asset's site rules with its status", async () => {
    const rules = "/a /b 301";
    await postStatus(assetId, { status: "running" });
    await runtime.deps.storage.put(`assets/${assetId}/files/_redirects`, new Response(rules).body!, "text/plain", rules.length);
    vi.spyOn(runtime.deps.writes, "saveJob").mockRejectedValueOnce(new Error("database unavailable"));
    await postStatus(assetId, { status: "completed", fileCount: 1 });
    await handleScheduled(runtime.deps);
    expect(await runtime.deps.metadata.find(assetId)).toMatchObject({ status: "ready", hosting: { redirects: [expect.anything()] } });
  });

  test("what an extractor writes for a deleted version goes, though it never sends a last report", async () => {
    await postStatus(versionJobId, { status: "running" });
    await runtime.deps.writes.deleteVersion({ version: (await runtime.deps.versions.find(versionId))! });
    const late = `assets/${assetId}/v/${versionId}/files/late.txt`;
    await seedFile(late);
    await postStatus(versionJobId, { status: "running" });
    await handleScheduled(runtime.deps);
    expect(await runtime.deps.storage.head(late)).toBeNull();
  });

  test("cleanup keeps a prefix that is queued again while it is being emptied", async () => {
    const { deps } = runtime;
    await deps.writes.deleteVersion({ version: (await deps.versions.find(versionId))! });
    const prefix = `assets/${assetId}/v/${versionId}/`;
    await deps.pendingCleanup.add(prefix);
    const [{ createdAt }] = await deps.pendingCleanup.list(1);
    const late = `${prefix}files/late.txt`;
    const list = deps.storage.list.bind(deps.storage);
    vi.useFakeTimers({ now: createdAt + 1_000, toFake: ["Date"] });
    try {
      const listed = vi.spyOn(deps.storage, "list").mockImplementation(async (...args) => {
        const page = await list(...args);
        if (args[0] === prefix) {
          listed.mockRestore();
          await seedFile(late);
          await postStatus(versionJobId, { status: "running" });
        }
        return page;
      });
      await drainPendingCleanups(deps.storage, deps.pendingCleanup, new SubrequestBudget(500));
      expect(await deps.storage.head(late)).not.toBeNull();
      await drainPendingCleanups(deps.storage, deps.pendingCleanup, new SubrequestBudget(500));
      expect(await deps.storage.head(late)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a version serves only its own files, through a lost status write and a repeated callback", async () => {
    await uploadVersion(readableZip());
    await seedFile(`assets/${assetId}/files/first-only.txt`);
    expect(await statusOf("first-only.txt")).toBe(404);

    await postStatus(versionJobId, { status: "running" });
    await seedFile(`assets/${assetId}/v/${versionId}/files/kept.txt`);
    const find = vi.spyOn(runtime.deps.versions, "find").mockRejectedValueOnce(new Error("database unavailable"));
    await postStatus(versionJobId, { status: "completed", fileCount: 1, extractedSize: 1 });
    find.mockRestore();
    expect((await runtime.deps.versions.find(versionId))!.status).toBe("extracting");
    expect([await statusOf("kept.txt"), await statusOf("first-only.txt")]).toEqual([200, 404]);

    await postStatus(versionJobId, { status: "completed", fileCount: 1, extractedSize: 1 });
    await postStatus(versionJobId, { status: "running" });
    expect([await statusOf("kept.txt"), await statusOf("first-only.txt")]).toEqual([200, 404]);
  });

  test("retrying the job of a zip version extracted under the asset's prefix serves only its own files throughout", async () => {
    await uploadVersion(readableZip());
    const version = (await runtime.deps.versions.find(versionId))!;
    vi.spyOn(runtime.deps.versions, "find").mockResolvedValue({ ...version, createdAt: Date.UTC(2026, 10, 7) });
    vi.spyOn(runtime.deps.versions, "findLatest").mockImplementation(() => runtime.deps.versions.find(versionId));
    await seedFile(`assets/${assetId}/files/kept.txt`);
    await seedFile(`assets/${assetId}/files/first-only.txt`);
    const job = (await runtime.deps.jobs.find(versionJobId))!;
    await runtime.deps.jobs.save({ ...job, status: "failed", retryCount: 6 });

    expect((await post(`/api/v1/jobs/${versionJobId}/retry`, "", { "X-Session-Id": sessionId })).status).toBe(200);
    expect(await drainQueue()).toEqual([versionMessage()]);
    expect((await postStatus(versionJobId, { status: "running" })).status).toBe(200);
    expect([await statusOf("kept.txt"), await statusOf("first-only.txt")]).toEqual([200, 404]);

    await seedFile(`assets/${assetId}/v/${versionId}/files/kept.txt`);
    expect((await postStatus(versionJobId, { status: "completed", fileCount: 1, extractedSize: 1 })).status).toBe(200);
    expect([await statusOf("kept.txt"), await statusOf("first-only.txt")]).toEqual([200, 404]);
  });

  test("a job that completes on a later run no longer shows the error of an earlier one", async () => {
    await postStatus(versionJobId, { status: "failed", error: "retry limit reached" });
    await postStatus(versionJobId, { status: "running" });
    expect((await runtime.deps.jobs.find(versionJobId))!.error).toBe("retry limit reached");

    await postStatus(versionJobId, { status: "completed", fileCount: 2 });
    expect((await runtime.deps.jobs.find(versionJobId))!.error).toBeUndefined();
  });

  test("a job that completes with entry errors reports them", async () => {
    await postStatus(versionJobId, { status: "failed", error: "retry limit reached" });
    await postStatus(versionJobId, { status: "completed", fileCount: 2, error: "1 of 3 entries failed" });
    expect((await runtime.deps.jobs.find(versionJobId))!.error).toBe("1 of 3 entries failed");
  });

  test("exhausting a version job's retry budget leaves the asset alone", async () => {
    runtime.deps.extractionStuckThresholdMs = -1000;
    const rootJob = (await runtime.deps.jobs.find(assetId))!;
    await runtime.deps.jobs.save({ ...rootJob, status: "completed" });
    const job = (await runtime.deps.jobs.find(versionJobId))!;
    await runtime.deps.jobs.save({ ...job, status: "failed", retryCount: 5 });

    await handleScheduled(runtime.deps);

    expect((await runtime.deps.jobs.find(versionJobId))!.status).toBe("failed");
    expect((await runtime.deps.versions.find(versionId))!.status).toBe("failed");
    expect((await runtime.deps.metadata.find(assetId))!.status).not.toBe("failed");
  });

  test.each([
    ["archive exceeds extraction limits", "Max retries (5) exceeded; last reported error: archive exceeds extraction limits"],
    [undefined, "Max retries (5) exceeded"],
    ["Max retries (5) exceeded; last reported error: boom", "Max retries (5) exceeded; last reported error: boom"],
  ])("exhausting the retry budget keeps the last reported error: %s", async (error, expected) => {
    const job = (await runtime.deps.jobs.find(versionJobId))!;
    await runtime.deps.jobs.save({ ...job, status: "failed", retryCount: 5, error });

    await handleScheduled(runtime.deps);

    expect((await runtime.deps.jobs.find(versionJobId))!.error).toBe(expected);
  });

  test("a completed version job does not mark the extracting asset ready", async () => {
    expect((await postStatus(assetId, { status: "running" })).status).toBe(200);
    const job = (await runtime.deps.jobs.find(versionJobId))!;
    await runtime.deps.jobs.save({ ...job, status: "completed" });

    await handleScheduled(runtime.deps);

    expect((await runtime.deps.metadata.find(assetId))!.status).toBe("extracting");
  });
});
