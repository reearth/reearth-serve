// What a status report from the extractor may change on a job and its asset.
import { beforeEach, describe, expect, test } from "vitest";
import { createApp } from "../../core/app";
import type { Job } from "../../shared/api";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const MINUTE = 60_000;

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let assetId: string;
let sessionId: string;

async function report(body: object): Promise<void> {
  const res = await app.fetch(new Request(`http://localhost/api/internal/jobs/${assetId}/status`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
  }));
  expect(res.status).toBe(200);
}

const asset = async () => (await runtime.deps.metadata.find(assetId))!;
const job = async () => (await runtime.deps.jobs.find(assetId))!;

/** Moves the uploaded asset into a project, where it has no expiry until a member sets one. */
async function inProject(expiresAt: number): Promise<void> {
  await runtime.deps.metadata.save({ ...(await asset()), projectId: "p1", expiresAt }, 0);
}

beforeEach(async () => {
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  app = createApp(runtime.deps);
  const res = await app.fetch(new Request("http://localhost/api/v1/assets", {
    method: "POST",
    body: "archive",
    headers: { "Content-Type": "application/zip", "Content-Length": "7", "X-Filename": "a.zip" },
  }));
  expect(res.status).toBe(201);
  sessionId = res.headers.get("X-Session-Id")!;
  assetId = ((await res.json()) as { asset: { id: string } }).asset.id;
});

describe("the expiry of an asset", () => {
  test.each(["running", "completed"])("of a project stays where a member set it, on a %s report", async (status) => {
    const expiresAt = Date.now() + MINUTE;
    await inProject(expiresAt);
    await report({ status });
    expect((await asset()).expiresAt).toBe(expiresAt);
  });

  test.each(["running", "completed", "failed"])("of a project stays when a member sets it during a %s report", async (status) => {
    await inProject(0);
    const expiresAt = Date.now() + MINUTE;
    const { metadata } = runtime.deps;
    const find = metadata.find.bind(metadata);
    metadata.find = async (id) => {
      const found = await find(id);
      metadata.find = find;
      await metadata.update(assetId, { expiresAt });
      return found;
    };
    await report({ status });
    expect((await asset()).expiresAt).toBe(expiresAt);
  });

  test.each(["running", "completed"])("of a demo asset moves on with a %s report", async (status) => {
    await runtime.deps.metadata.update(assetId, { expiresAt: Date.now() + MINUTE });
    await report({ status });
    expect((await asset()).expiresAt).toBeGreaterThan(Date.now() + 30 * MINUTE);
  });
});

describe("a completed job", () => {
  test.each(["running", "failed"])("ignores a late %s report", async (status) => {
    await report({ status: "completed", fileCount: 3, extractedSize: 9 });
    const before = [await job(), await asset()];
    await report({ status, error: "late", fileCount: 1 });
    expect([await job(), await asset()]).toEqual(before);
  });

  test("takes a repeated completed report", async () => {
    await report({ status: "completed", fileCount: 3 });
    await report({ status: "completed", fileCount: 3 });
    expect([(await job()).status, (await asset()).status, (await asset()).fileCount]).toEqual(["completed", "ready", 3]);
  });
});

describe("a client that reads the job", () => {
  const read = async (path: string) => {
    const res = await app.fetch(new Request(`http://localhost/api/v1/jobs${path}`, { headers: { "X-Session-Id": sessionId } }));
    expect(res.status).toBe(200);
    return res.json();
  };
  const seen = async () => {
    const one = await read(`/${assetId}`) as Job;
    expect((await read("") as { jobs: Job[] }).jobs).toEqual([one]);
    return one;
  };

  test("sees how many files a completed extraction could not store", async () => {
    await report({ status: "completed", totalFiles: 5, fileCount: 3, failedFiles: 2, error: "2 of 5 entries failed to extract; first: a.txt: upload: 503" });
    expect(await seen()).toMatchObject({ status: "completed", failedFiles: 2, error: expect.stringContaining("a.txt") });
  });

  test("sees no failed files when all were stored", async () => {
    await report({ status: "completed", totalFiles: 5, fileCount: 5 });
    expect(await seen()).not.toHaveProperty("failedFiles");
  });

  test("sees the number of the last report when a run is repeated", async () => {
    await report({ status: "completed", totalFiles: 5, fileCount: 3, failedFiles: 2, error: "2 of 5 entries failed to extract; first: a.txt: upload: 503" });
    await report({ status: "completed", totalFiles: 5, fileCount: 5 });
    expect(await seen()).not.toHaveProperty("failedFiles");
  });

  test("sees a failed job when no file was stored, and the next run can still complete it", async () => {
    await report({ status: "running", totalFiles: 5 });
    await report({ status: "failed", error: "no file could be extracted; the first of 5: a.txt: upload: 503" });
    expect(await seen()).toMatchObject({ status: "failed", error: expect.stringContaining("no file could be extracted") });
    await report({ status: "completed", totalFiles: 5, fileCount: 5 });
    expect(await seen()).toMatchObject({ status: "completed", fileCount: 5 });
    expect(await seen()).not.toHaveProperty("error");
  });
});
