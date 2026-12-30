import { expect, test } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import type { Job } from "../../core/job/model";
import { MAX_RESTARTS, MAX_RETRIES } from "../../core/job/retry-budget";
import type { Deps } from "../../core/types";
import { buildNodeRuntime } from "./deps";

const SESSION = "0".repeat(16);
const ON = { INTERNAL_API_SECRET: "test-secret", CLEANUP_SCHEDULED: "true" };
const TYPES = ["archive-extraction", "integrity-verification", "integrity-backfill"] as const;

async function serve(env: Record<string, string> = ON, over: Partial<Deps> = {}, launcher: Partial<Deps["containers"]> = { archiveExtractorAvailable: true }) {
  const { deps } = buildNodeRuntime(env);
  Object.assign(deps.containers, launcher);
  Object.assign(deps, over);
  await deps.sessions.save({ id: SESSION, createdAt: 1, expiresAt: Date.now() + 3_600_000 }, 3600);
  const app = createApp(deps);
  const now = Date.now();
  await deps.metadata.save({ id: "a1", filename: "a.tar", contentType: "application/x-tar", size: 1, type: "archive", archiveFormat: "tar", status: "failed", createdAt: now, expiresAt: 0, sessionId: SESSION }, 0);
  return {
    deps,
    fail: (job: Partial<Job> = {}) => deps.jobs.save({
      id: "a1", assetId: "a1", type: "archive-extraction", status: "failed", createdAt: now, updatedAt: now, sessionId: SESSION, retryCount: 0, ...job,
    }),
    async willRetry(): Promise<unknown[]> {
      const get = async (path: string) => (await app.fetch(new Request(`http://localhost/api/v1${path}`, { headers: { "X-Session-Id": SESSION } }))).json();
      const { job } = (await get("/jobs/a1")) as { job: Record<string, unknown> };
      const { jobs } = (await get("/jobs")) as { jobs: Record<string, unknown>[] };
      return [job.willRetry, jobs[0].willRetry];
    },
  };
}

test.each<[string, Partial<Job>, boolean]>([
  ["a first failure", {}, true],
  ["the last retry left", { retryCount: MAX_RETRIES - 1 }, true],
  ["no retry left", { retryCount: MAX_RETRIES }, false],
  ["no retry left, but progress since the last one", { retryCount: MAX_RETRIES, fileCount: 2, retryFileCount: 1 }, true],
  ["the last restart left", { restarts: MAX_RESTARTS - 1 }, true],
  ["no restart left", { restarts: MAX_RESTARTS }, false],
])("%s: the job and the list say what the cleanup then does", async (_, job, expected) => {
  const { deps, fail, willRetry } = await serve();
  await fail(job);
  expect(await willRetry()).toEqual([expected, expected]);
  await handleScheduled(deps);
  expect((await deps.jobs.find("a1"))!.status).toBe(expected ? "pending" : "failed");
});

test.each(["pending", "running", "completed"] as const)("a %s job does not have the field", async (status) => {
  const { fail, willRetry } = await serve();
  await fail({ status });
  expect(await willRetry()).toEqual([undefined, undefined]);
});

test.each<[string, Parameters<typeof serve>, readonly string[]]>([
  ["everything on", [ON], TYPES],
  ["no word about a schedule", [{ INTERNAL_API_SECRET: "test-secret" }], []],
  ["the word that nothing runs the cleanup", [{ ...ON, CLEANUP_SCHEDULED: "false" }], []],
  ["no secret, so nobody can call the cron", [{ CLEANUP_SCHEDULED: "true" }], []],
  ["no extraction queue, without which the cleanup sends nothing", [ON, { extractionQueue: null }], []],
  ["no verification queue", [ON, { verificationQueue: null }], ["archive-extraction", "integrity-backfill"]],
  ["no backfill queue", [ON, { backfillQueue: null }], ["archive-extraction", "integrity-verification"]],
  ["no extractor", [ON, {}, {}], ["integrity-verification", "integrity-backfill"]],
  ["no verifier", [ON, {}, { archiveExtractorAvailable: true, integrityVerifierAvailable: false }], ["archive-extraction"]],
])("with %s, only the types that this server starts again are true", async (_, setup, restarted) => {
  const { fail, willRetry } = await serve(...setup);
  for (const type of TYPES) {
    await fail({ type });
    expect(await willRetry(), type).toEqual([restarted.includes(type), restarted.includes(type)]);
  }
});

test.each(["TRUE", "1", "yes"])("CLEANUP_SCHEDULED=%s stops the server at start", (value) => {
  expect(() => buildNodeRuntime({ ...ON, CLEANUP_SCHEDULED: value })).toThrow('CLEANUP_SCHEDULED must be "true" or "false"');
});
