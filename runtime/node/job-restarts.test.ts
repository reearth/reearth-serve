import { beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { MAX_RESTARTS } from "../../core/job/retry-budget";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const SESSION = "0".repeat(16);

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let starts: number;
let files: number;

const job = async () => (await runtime.deps.jobs.find("a1"))!;
const post = (path: string, headers: Record<string, string>, body?: object) =>
  app.fetch(new Request(`http://localhost${path}`, { method: "POST", headers, body: body && JSON.stringify(body) }));
const report = (body: object) =>
  post("/api/internal/jobs/a1/status", { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` }, body);

/** Runs that each store one more file and then end without finishing, with the cron after each. */
async function stopAfterProgress(runs: number): Promise<void> {
  for (let i = 0; i < runs; i++) {
    await report({ status: "running", fileCount: ++files });
    await report({ status: "failed", error: "stopped" });
    await handleScheduled(runtime.deps);
  }
}

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  starts = 0;
  files = 0;
  runtime.deps.extractionQueue = { send: async () => void starts++ };
  app = createApp(runtime.deps);
  const now = Date.now();
  await runtime.deps.sessions.save({ id: SESSION, createdAt: now, expiresAt: now + 60_000 }, 60);
  await runtime.deps.metadata.save({
    id: "a1", filename: "a.tar", contentType: "application/x-tar", size: 1, createdAt: now, expiresAt: 0, sessionId: SESSION,
    type: "archive", status: "extracting", archiveFormat: "tar", jobId: "a1",
  }, 0);
  await runtime.deps.jobs.save({ id: "a1", assetId: "a1", sessionId: SESSION, type: "archive-extraction", status: "running", createdAt: now, updatedAt: now });
});

test("a job that moves on in every run completes after many restarts", async () => {
  await stopAfterProgress(MAX_RESTARTS);
  expect(starts).toBe(MAX_RESTARTS);
  expect((await job()).status).toBe("pending");
  expect((await report({ status: "completed", fileCount: files })).status).toBe(200);
  expect((await job()).status).toBe("completed");
});

test("a job that never completes is not started for ever, although its runs report progress", async () => {
  await stopAfterProgress(MAX_RESTARTS + 20);
  expect(starts).toBe(MAX_RESTARTS);
  expect(await job()).toMatchObject({ status: "failed", error: `Stopped after ${MAX_RESTARTS} restarts; last reported error: stopped` });
  expect((await runtime.deps.metadata.find("a1"))?.status).toBe("failed");
});

test.each(["/jobs/a1/retry", "/assets/a1/extract"])("POST %s gives the job its restarts back", async (path) => {
  await stopAfterProgress(MAX_RESTARTS + 1);
  expect((await post(`/api/v1${path}`, { "X-Session-Id": SESSION })).ok).toBe(true);
  starts = 0;
  await stopAfterProgress(2);
  expect(starts).toBe(2);
});
