// Two writers of one job's state, where the second one read the state before
// the first one wrote it.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";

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
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET });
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
