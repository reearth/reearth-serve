import { withDetail } from "../../core/errors.testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import type { Job } from "../../core/job/model";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SESSION = "0".repeat(16);
const HOUR = 60 * 60 * 1000;
const PATHS = ["/jobs/a1/retry", "/assets/a1/extract"];

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let starts: number;

const post = (path: string) =>
  app.fetch(new Request(`http://localhost/api/v1${path}`, { method: "POST", headers: { "X-Session-Id": SESSION } }));

async function fail(id: string): Promise<void> {
  const job: Job = { id, assetId: id, sessionId: SESSION, type: "archive-extraction", status: "failed", createdAt: 1, updatedAt: 1 };
  const asset = (await runtime.deps.metadata.find(id))!;
  await runtime.deps.metadata.save({ ...asset, status: "failed" }, 0);
  await runtime.deps.jobs.save(job);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true" });
  starts = 0;
  runtime.deps.extractionQueue = { send: async () => void starts++ };
  app = createApp(runtime.deps);
  await runtime.deps.sessions.save({ id: SESSION, createdAt: Date.now(), expiresAt: Date.now() + 24 * HOUR }, 24 * 3600);
  for (const id of ["a1", "a2"]) {
    await runtime.deps.metadata.save({
      id, filename: "a.tar", contentType: "application/x-tar", size: 1, createdAt: 1, expiresAt: 0, sessionId: SESSION,
      type: "archive", status: "failed", archiveFormat: "tar", jobId: id,
    }, 0);
    await fail(id);
  }
});
afterEach(() => void vi.useRealTimers());

describe("starting a failed job again", () => {
  test.each(PATHS)("POST %s works three times in an hour, one after the other, and then again after the hour", async (path) => {
    for (let i = 0; i < 3; i++) {
      expect((await post(path)).ok).toBe(true);
      await fail("a1");
    }
    vi.setSystemTime(Date.now() + 10 * 60 * 1000);
    const refused = await post(path);
    expect([refused.status, refused.headers.get("Retry-After")]).toEqual([429, String(50 * 60)]);
    expect(await refused.json()).toEqual(withDetail("The job was started again too often; wait for Retry-After", 429, "rate_limited"));
    expect(starts).toBe(3);
    expect((await runtime.deps.jobs.find("a1"))?.status).toBe("failed");

    expect((await post(path.replace("a1", "a2"))).ok).toBe(true);
    vi.setSystemTime(Date.now() + 50 * 60 * 1000);
    expect((await post(path)).ok).toBe(true);
    expect(starts).toBe(5);
  });

  test("a completed job cannot restart", async () => {
    await runtime.deps.jobs.save({ ...(await runtime.deps.jobs.find("a1"))!, status: "completed" });
    const res = await post("/jobs/a1/retry");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(withDetail("Job already completed", 409, "job_completed"));
  });

  test.each([
    ["archive-extraction", "Nothing left to extract"],
    ["integrity-verification", "Nothing left to verify"],
    ["integrity-backfill", "Nothing left to verify"],
  ] as const)("a %s job without its asset has nothing to run", async (type, detail) => {
    await runtime.deps.jobs.save({ ...(await runtime.deps.jobs.find("a1"))!, type, assetId: "gone" });
    const res = await post("/jobs/a1/retry");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(withDetail(detail, 409, "nothing_to_run"));
  });

  test("counts both routes together", async () => {
    for (const path of [...PATHS, ...PATHS]) {
      await fail("a1");
      await post(path);
    }
    expect(starts).toBe(3);
  });

  test("a job that has not ended can be sent again no more often", async () => {
    for (let i = 0; i < 5; i++) await post("/jobs/a1/retry");
    expect(starts).toBe(3);
  });

  test.each(["integrity-verification", "integrity-backfill"] as const)("holds for a job of type %s", async (type) => {
    const queue = { send: async () => void starts++ };
    Object.assign(runtime.deps, { verificationQueue: queue, backfillQueue: queue });
    const asset = (await runtime.deps.metadata.find("a1"))!;
    await runtime.deps.metadata.save({ ...asset, integrity: type === "integrity-verification" ? "pending" : undefined }, 0);
    await runtime.deps.jobs.save({ id: "check", assetId: "a1", sessionId: SESSION, type, error: "read failure", completedAt: 2, status: "failed", createdAt: 1, updatedAt: 1 });
    const answers: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await post("/jobs/check/retry");
      answers.push(res.status);
      if (res.ok) {
        expect(await res.json()).toEqual({ job: {
          id: "check", assetId: "a1", sessionId: SESSION, type, status: "pending",
          createdAt: 1, updatedAt: Date.now(), retryCount: 0, restarts: 0,
        } });
      }
    }
    expect([answers, starts]).toEqual([[200, 200, 200, 429], 3]);
  });

  test("two extractions asked for at once start one job, also when it is the last start of the hour", async () => {
    for (let i = 0; i < 2; i++) {
      await post(PATHS[1]);
      await fail("a1");
    }
    const answers = await Promise.all([post(PATHS[1]), post(PATHS[1])]);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 201]);
    expect(starts).toBe(3);
  });

  test.each(PATHS)("POST %s does not count when the job changed meanwhile", async (path) => {
    const { jobs, writes } = runtime.deps;
    const lost = [vi.spyOn(jobs, "replace").mockResolvedValue(false), vi.spyOn(writes, "saveJob").mockResolvedValue(false)];
    for (let i = 0; i < 4; i++) {
      const res = await post(path);
      expect(res.status).toBe(409);
      if (path === "/jobs/a1/retry") expect(await res.json()).toEqual(withDetail("The job changed meanwhile", 409, "concurrent_change"));
    }
    for (const spy of lost) spy.mockRestore();
    expect((await post(path)).ok).toBe(true);
  });
});

test("the first extraction of an asset is not counted", async () => {
  await runtime.deps.metadata.save({ ...(await runtime.deps.metadata.find("a1"))!, id: "a3", status: "ready", jobId: undefined }, 0);
  for (let i = 0; i < 4; i++) {
    expect((await post("/assets/a3/extract")).status).toBe(201);
    await fail("a3");
  }
  expect((await post("/assets/a3/extract")).status).toBe(429);
});

test("first extractions asked for at once start one job, and all get that job", async () => {
  await runtime.deps.metadata.save({ ...(await runtime.deps.metadata.find("a1"))!, id: "a3", status: "ready", jobId: undefined }, 0);
  const answers = await Promise.all(Array.from({ length: 5 }, () => post("/assets/a3/extract")));
  expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 201]);
  const { createdAt } = (await runtime.deps.jobs.find("a3"))!;
  for (const res of answers) {
    const body = await res.json();
    expect(body).toMatchObject({ job: { id: "a3", status: "pending", createdAt } });
    expect(body).not.toHaveProperty("job.failureClass");
  }
  expect(starts).toBe(1);
  expect((await runtime.deps.metadata.find("a3"))?.jobId).toBe("a3");
});
