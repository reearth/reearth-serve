// Two writers of one job's state, where the second one read the state before
// the first one wrote it.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { touchPendingJob } from "../../core/job/usecase";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const SESSION = "0".repeat(16);

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;

const report = async (body: object) =>
  (await app.fetch(new Request("http://localhost/api/internal/jobs/a1/status", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
  }))).status;

/** Runs `other` once, after the next writer has read the asset and before it writes. */
function between(other: () => Promise<unknown>) {
  const find = runtime.deps.metadata.find.bind(runtime.deps.metadata);
  vi.spyOn(runtime.deps.metadata, "find").mockImplementationOnce(async (id) => {
    const asset = await find(id);
    await other();
    return asset;
  });
}

const state = async () => [(await runtime.deps.jobs.find("a1"))?.status, (await runtime.deps.metadata.find("a1"))?.status];

beforeEach(async () => {
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  runtime.deps.extractionQueue = { send: async () => {} };
  app = createApp(runtime.deps);
  const now = Date.now();
  await runtime.deps.metadata.save({
    id: "a1", filename: "a.tar", contentType: "application/x-tar", size: 1, createdAt: now, expiresAt: 0,
    status: "extracting", archiveFormat: "tar", jobId: "a1",
  }, 0);
  await runtime.deps.jobs.save({ id: "a1", assetId: "a1", type: "archive-extraction", status: "running", createdAt: now, updatedAt: now });
});

describe("a job that completes while something else decides about it", () => {
  const complete = async () => expect(await report({ status: "completed", fileCount: 3 })).toBe(200);
  const completed = ["completed", "ready"];

  test.each(["failed", "running"])("is not set back by a %s report", async (status) => {
    between(complete);
    await report({ status, error: "late" });
    expect(await state()).toEqual(completed);
  });

  test("is not queued again by the cron", async () => {
    runtime.deps.extractionStuckThresholdMs = -1000;
    between(complete);
    await handleScheduled(runtime.deps);
    expect(await state()).toEqual(completed);
  });

  test("is not failed by the cron", async () => {
    runtime.deps.extractionStuckThresholdMs = -1000;
    const job = (await runtime.deps.jobs.find("a1"))!;
    await runtime.deps.jobs.save({ ...job, retryCount: 5 });
    between(complete);
    await handleScheduled(runtime.deps);
    expect(await state()).toEqual(completed);
  });
});

describe("other writers that read a job before it completed", () => {
  const completeRow = async (id = "a1") => {
    const job = (await runtime.deps.jobs.find(id))!;
    await runtime.deps.jobs.save({ ...job, status: "completed", updatedAt: job.updatedAt + 1 });
  };
  /** Completes the job right after the next writer has read it. */
  const completeAfterFind = (id: string) => {
    const find = runtime.deps.jobs.find.bind(runtime.deps.jobs);
    vi.spyOn(runtime.deps.jobs, "find").mockImplementationOnce(async (wanted) => {
      const job = await find(wanted);
      await completeRow(id);
      return job;
    });
  };
  const post = (path: string) => app.fetch(new Request(`http://localhost/api/v1${path}`, { method: "POST", headers: { "X-Session-Id": SESSION } }));
  const setStatus = async (status: "failed" | "pending") => {
    const job = (await runtime.deps.jobs.find("a1"))!;
    await runtime.deps.jobs.save({ ...job, status });
  };

  test("a job that is touched after a failed launch stays completed", async () => {
    await setStatus("pending");
    completeAfterFind("a1");
    await touchPendingJob(runtime.deps.jobs, "a1");
    expect((await runtime.deps.jobs.find("a1"))?.status).toBe("completed");
  });

  test.each(["running", "failed"])("a verification that completed is not set back by a %s report", async (status) => {
    const now = Date.now();
    await runtime.deps.metadata.save({ id: "a2", filename: "b.bin", contentType: "x/y", size: 1, createdAt: now, expiresAt: 0, integrity: "pending" }, 0);
    await runtime.deps.jobs.save({ id: "check", assetId: "a2", type: "integrity-verification", status: "running", createdAt: now, updatedAt: now });
    between(() => completeRow("check"));
    await app.fetch(new Request("http://localhost/api/internal/jobs/check/status", {
      method: "POST", body: JSON.stringify({ status, error: "late" }), headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
    }));
    expect((await runtime.deps.jobs.find("check"))?.status).toBe("completed");
  });

  test.each(["running", "failed"])("a verification of a version that completed is not set back by a %s report", async (status) => {
    const now = Date.now();
    await runtime.deps.versions.save({ id: "v2", assetId: "a1", version: 2, filename: "b.bin", contentType: "x/y", size: 1, createdAt: now, integrity: "pending" });
    await runtime.deps.jobs.save({ id: "check", assetId: "a1", versionId: "v2", type: "integrity-verification", status: "running", createdAt: now, updatedAt: now });
    const find = runtime.deps.versions.find.bind(runtime.deps.versions);
    vi.spyOn(runtime.deps.versions, "find").mockImplementationOnce(async (id) => {
      const version = await find(id);
      await completeRow("check");
      return version;
    });
    await app.fetch(new Request("http://localhost/api/internal/jobs/check/status", {
      method: "POST", body: JSON.stringify({ status, error: "late" }), headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
    }));
    expect((await runtime.deps.jobs.find("check"))?.status).toBe("completed");
  });

  test.each(["/jobs/a1/retry", "/assets/a1/extract"])("POST %s does not start a job again that completed meanwhile", async (path) => {
    const now = Date.now();
    const asset = (await runtime.deps.metadata.find("a1"))!;
    await runtime.deps.sessions.save({ id: SESSION, createdAt: now, expiresAt: now + 60_000 }, 60);
    await runtime.deps.jobs.save({ ...(await runtime.deps.jobs.find("a1"))!, sessionId: SESSION });
    await runtime.deps.metadata.save({ ...asset, type: "archive", sessionId: SESSION, status: "failed" }, 0);
    await setStatus("failed");
    completeAfterFind("a1");
    expect((await post(path)).status).toBe(409);
    expect((await runtime.deps.jobs.find("a1"))?.status).toBe("completed");
  });
});

describe("the cron starts a job again", () => {
  const tick = async () => {
    runtime.deps.extractionStuckThresholdMs = -1000;
    await handleScheduled(runtime.deps);
  };
  const retries = async () => (await runtime.deps.jobs.find("a1"))?.retryCount ?? 0;

  test.each(["failed", "running"])("and counts it when the job reports %s while the message is sent", async (status) => {
    let starts = 0;
    runtime.deps.extractionQueue = { send: async () => { starts++; await report({ status, error: "stopped" }); } };
    for (let i = 0; i < 20; i++) await tick();
    expect(starts).toBe(5);
    expect((await state())[0]).toBe("failed");
  });

  test("only when the count can be saved", async () => {
    const send = vi.fn(async () => {});
    runtime.deps.extractionQueue = { send };
    vi.spyOn(runtime.deps.jobs, "replace").mockRejectedValue(new Error("database"));
    await tick().catch(() => {});
    expect(send).not.toHaveBeenCalled();
  });

  test("and does not count a message that could not be sent", async () => {
    const before = await runtime.deps.jobs.find("a1");
    runtime.deps.extractionQueue = { send: async () => { throw new Error("queue"); } };
    await tick();
    expect(await retries()).toBe(0);
    expect(await runtime.deps.jobs.find("a1")).toEqual(before);
  });
});
