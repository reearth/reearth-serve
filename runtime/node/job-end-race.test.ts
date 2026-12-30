import { expectProblem } from "../../core/errors.testing";
// Two writers of one job's state, where the second one read the state before
// the first one wrote it.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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

describe("an extract request for an asset that changes meanwhile", () => {
  const container = { index: "assets/a1/_archive/container.v1", directory: { offset: 10, size: 20 }, rootPrefix: "" };
  let sent: unknown[];

  const extract = () => app.fetch(new Request("http://localhost/api/v1/assets/a1/extract", { method: "POST", headers: { "X-Session-Id": SESSION } }));

  /** Runs `other` between the request's first two reads of the asset and its job, whichever comes first. */
  function betweenReads(other: () => Promise<unknown>) {
    let reads = 0;
    const { metadata, jobs } = runtime.deps;
    for (const store of [metadata, jobs]) {
      const find = store.find.bind(store) as (id: string) => Promise<unknown>;
      vi.spyOn(store as { find: typeof find }, "find").mockImplementation(async (id) => {
        const first = reads++ === 0;
        const row = await find(id);
        if (first) await other();
        return row;
      });
    }
  }

  const deleteBeforeSave = () => {
    const save = runtime.deps.writes.saveJob.bind(runtime.deps.writes);
    vi.spyOn(runtime.deps.writes, "saveJob").mockImplementationOnce(async (input) => {
      await runtime.deps.writes.deleteAsset({ asset: (await runtime.deps.metadata.find("a1"))! });
      return save(input);
    });
  };

  beforeEach(async () => {
    sent = [];
    runtime.deps.extractionQueue = { send: async (message) => void sent.push(message) };
    const now = Date.now();
    await runtime.deps.sessions.save({ id: SESSION, createdAt: now, expiresAt: now + 60_000 }, 60);
    await runtime.deps.metadata.save({ ...(await runtime.deps.metadata.find("a1"))!, type: "archive", sessionId: SESSION }, 0);
  });

  describe("when the cron repairs an asset whose job already completed", () => {
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const job = (await runtime.deps.jobs.find("a1"))!;
      await runtime.deps.jobs.save({ ...job, status: "completed", fileCount: 3, updatedAt: Date.now() });
    });
    afterEach(() => void vi.useRealTimers());

    test("a new extraction stays pending", async ({ onTestFinished }) => {
      const log = vi.spyOn(console, "log");
      onTestFinished(() => log.mockRestore());
      between(async () => expect((await extract()).status).toBe(201));
      await handleScheduled(runtime.deps);
      expect(await state()).toEqual(["pending", "pending"]);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Reconciled stuck asset a1"));
    });

    test("a new extraction that finishes keeps its file count", async () => {
      vi.setSystemTime(Date.now() + 1);
      between(async () => {
        expect((await extract()).status).toBe(201);
        expect(await report({ status: "running" })).toBe(200);
        expect(await report({ status: "completed", fileCount: 5 })).toBe(200);
      });
      await handleScheduled(runtime.deps);
      expect(await state()).toEqual(["completed", "ready"]);
      expect((await runtime.deps.metadata.find("a1"))?.fileCount).toBe(5);
    });

    test.each([[0, 1], [1000, 1000], [-1, 1]])("a request that read the job before repair gets a conflict with a clock offset of %i ms", async (offset, advance) => {
      const updatedAt = Date.now();
      vi.setSystemTime(updatedAt + offset);
      between(() => handleScheduled(runtime.deps));
      await expectProblem(await extract(), 409, "concurrent_change");
      expect(await state()).toEqual(["completed", "ready"]);
      expect((await runtime.deps.jobs.find("a1"))?.updatedAt).toBe(updatedAt + advance);
      expect((await runtime.deps.metadata.find("a1"))?.fileCount).toBe(3);
      expect(sent).toEqual([]);
    });

    test("deleting the asset before the repair leaves the job unchanged and logs no repair", async ({ onTestFinished }) => {
      const job = await runtime.deps.jobs.find("a1");
      const log = vi.spyOn(console, "log");
      onTestFinished(() => log.mockRestore());
      vi.setSystemTime(Date.now() + 1);
      deleteBeforeSave();
      await handleScheduled(runtime.deps);
      expect(await runtime.deps.metadata.find("a1")).toBeNull();
      expect(await runtime.deps.jobs.find("a1")).toEqual(job);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Reconciled stuck asset a1"));
    });
  });

  test("leaves an extraction as it is that completed between the two reads", async () => {
    betweenReads(() => report({ status: "completed", fileCount: 3 }));
    const problem = await expectProblem(await extract(), 409, "already_extracted");
    expect(problem).toMatchObject({ detail: "The asset's first upload was already extracted." });
    expect(await runtime.deps.metadata.find("a1")).toMatchObject({ status: "ready", fileCount: 3 });
    expect((await runtime.deps.jobs.find("a1"))?.status).toBe("completed");
    expect(sent).toEqual([]);
  });

  test("keeps what a failed run recorded between the two reads", async () => {
    betweenReads(async () => {
      const job = (await runtime.deps.jobs.find("a1"))!;
      const asset = (await runtime.deps.metadata.find("a1"))!;
      await runtime.deps.writes.saveJob({ job: { ...job, status: "failed", updatedAt: job.updatedAt + 1 }, asset: { ...asset, status: "failed", container }, seen: job });
    });
    await extract();
    expect((await runtime.deps.metadata.find("a1"))?.container).toEqual(container);
  });

  test("starts over when the job is completed and the asset is not", async () => {
    await runtime.deps.metadata.save({ ...(await runtime.deps.metadata.find("a1"))!, status: "failed" }, 0);
    await runtime.deps.jobs.save({ ...(await runtime.deps.jobs.find("a1"))!, status: "completed" });
    expect((await extract()).status).toBe(201);
    expect(sent).toHaveLength(1);
  });

  test.each(["first", "repeated"])("does not start the %s extraction of an asset that is deleted before the write", async (which) => {
    if (which === "first") await runtime.deps.jobs.delete("a1");
    else await runtime.deps.jobs.save({ ...(await runtime.deps.jobs.find("a1"))!, status: "failed" });
    const before = await runtime.deps.jobs.find("a1");
    deleteBeforeSave();
    await expectProblem(await extract(), 409, "concurrent_change");
    expect(await runtime.deps.jobs.find("a1")).toEqual(before);
    expect(sent).toEqual([]);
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
