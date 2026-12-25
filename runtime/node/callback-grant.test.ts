import { beforeEach, describe, expect, test, vi } from "vitest";
import { RunGrantCodec, type RunGrant } from "../../core/container/grant";
import { buildNodeRuntime, type NodeRuntime } from "./deps";
import { createNodeHandler } from "./index";

const SECRET = "internal-secret";
const expiresAt = Math.floor(Date.now() / 1000) + 3600;
const grant: RunGrant = { kind: "extract", jobId: "job1", assetId: "a1", sourceKey: "assets/a1/data.zip", expiresAt };

let runtime: NodeRuntime;

beforeEach(async () => {
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET });
  const now = Date.now();
  for (const [id, assetId] of [["job1", "a1"], ["job2", "a2"]]) {
    await runtime.deps.metadata.save({ id: assetId, filename: "data.zip", contentType: "application/zip", size: 1, createdAt: now, expiresAt: 0 }, 0);
    await runtime.deps.jobs.save({ id, assetId, type: "archive-extraction", status: "running", createdAt: now, updatedAt: now });
  }
});

async function request(method: string, path: string, token: string, report: object = { status: "running", fileCount: 7 }): Promise<number> {
  return (await send(method, path, token, report)).status;
}

function send(method: string, path: string, token: string, report: object): Promise<Response> {
  return createNodeHandler(runtime)(new Request(`http://localhost:8788${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: method === "POST" ? JSON.stringify(report) : undefined,
  }));
}

const bearer = (changes: Partial<RunGrant> = {}, secret = SECRET) => new RunGrantCodec(secret).bearer({ ...grant, ...changes } as RunGrant);

test("a grant reports on its own job and asks about its own asset", async () => {
  expect(await request("POST", "/api/internal/jobs/job1/status", await bearer())).toBe(200);
  expect((await runtime.deps.jobs.find("job1"))?.fileCount).toBe(7);
  expect(await request("GET", "/api/internal/assets/a1/exists", await bearer())).toBe(200);
});

test("a grant opens nothing else, the cron included", async () => {
  for (const [method, path] of [
    ["POST", "/api/internal/jobs/job2/status"],
    ["GET", "/api/internal/assets/a2/exists"],
    ["POST", "/api/internal/jobs/job1/other"],
    ["POST", "/internal/cron"],
  ]) {
    expect(await request(method, path, await bearer()), path).toBe(401);
  }
  expect((await runtime.deps.jobs.find("job2"))?.fileCount).toBeUndefined();
});

test("a grant that ended, or that another secret signed, is refused", async () => {
  const path = "/api/internal/jobs/job1/status";
  expect(await request("POST", path, await bearer({ expiresAt: 1 }))).toBe(401);
  expect(await request("POST", path, await bearer({}, "another-secret"))).toBe(401);
  const { accessKeyId, secretAccessKey } = await new RunGrantCodec(SECRET).s3KeyPair(grant);
  expect(await request("POST", path, `${accessKeyId}.${secretAccessKey}`)).toBe(401);
});

test("the shared secret still works for both callbacks", async () => {
  expect(await request("POST", "/api/internal/jobs/job2/status", SECRET)).toBe(200);
  expect(await request("GET", "/api/internal/assets/a2/exists", SECRET)).toBe(200);
});

describe("a content hash", () => {
  const FORGED = "f".repeat(64);
  const verification: RunGrant = { kind: "verify", jobId: "check1", assetId: "a1", sourceKey: "assets/a1/data.zip", expiresAt };
  const hashOf = async (assetId: string) => {
    const asset = await runtime.deps.metadata.find(assetId);
    return [asset?.integrity, asset?.sha256];
  };

  beforeEach(async () => {
    const now = Date.now();
    await runtime.deps.metadata.save({ id: "a1", filename: "data.zip", contentType: "application/zip", size: 1, createdAt: now, expiresAt: 0, integrity: "pending" }, 0);
    await runtime.deps.jobs.save({ id: "check1", assetId: "a1", type: "integrity-verification", status: "running", createdAt: now, updatedAt: now });
  });

  test("is not taken from an extraction, whichever job it names", async () => {
    const report = { status: "completed", sha256: FORGED };
    expect(await request("POST", "/api/internal/jobs/check1/status", await bearer(), report)).toBe(401);
    expect(await request("POST", "/api/internal/jobs/check1/status", await bearer({ jobId: "check1" }), report)).toBe(401);
    expect(await request("POST", "/api/internal/jobs/job1/status", await bearer(), report)).toBe(200);
    expect(await hashOf("a1")).toEqual(["pending", undefined]);
    expect((await runtime.deps.jobs.find("check1"))?.status).toBe("running");
  });

  test("is taken from the verification, which cannot complete an extraction", async () => {
    const sign = (grant: RunGrant) => new RunGrantCodec(SECRET).bearer(grant);
    const report = { status: "completed", sha256: "a".repeat(64) };
    expect(await request("POST", "/api/internal/jobs/job1/status", await sign(verification), report)).toBe(401);
    expect(await request("POST", "/api/internal/jobs/job1/status", await sign({ ...verification, jobId: "job1" }), report)).toBe(401);
    expect((await runtime.deps.jobs.find("job1"))?.status).toBe("running");
    expect(await request("POST", "/api/internal/jobs/check1/status", await sign(verification), report)).toBe(200);
    expect(await hashOf("a1")).toEqual(["verified", "a".repeat(64)]);
  });
});

describe("a report that a container made up", () => {
  const path = "/api/internal/jobs/job1/status";

  test.each([
    { status: "zzz" },
    { status: "running", fileCount: "<img src=x>" },
    { status: "running", extractedSize: -5 },
    { status: "running", fileCount: 1e308 },
    { status: "failed", error: { a: 1 } },
    { status: "running", error: "a".repeat(100_000) },
  ])("is refused and changes nothing (%#)", async (report) => {
    const before = await runtime.deps.jobs.find("job1");
    expect(await request("POST", path, await bearer(), report)).toBe(400);
    expect(await runtime.deps.jobs.find("job1")).toEqual(before);
  });

  test("keeps the start of a long error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await request("POST", path, await bearer(), { status: "failed", error: "a".repeat(10_000) })).toBe(200);
    expect((await runtime.deps.jobs.find("job1"))?.error).toBe("a".repeat(4096));
  });

  test.each(["failed", "completed"])("cannot reopen a job that %s, or move its end", async (end) => {
    expect(await request("POST", path, await bearer(), { status: end })).toBe(200);
    const { status, completedAt } = (await runtime.deps.jobs.find("job1"))!;
    expect(await request("POST", path, await bearer(), { status: "running" })).toBe(409);
    expect(await request("POST", path, await bearer(), { status: end })).toBe(200);
    expect(await runtime.deps.jobs.find("job1")).toMatchObject({ status, completedAt });
  });

  test("runs the last steps of a completed job again when they failed", async () => {
    const report = async () => request("POST", path, await bearer(), { status: "completed", fileCount: 3, error: "1 of 4 entries failed" });
    await runtime.deps.metadata.delete("a1");
    await runtime.deps.versions.deleteByAssetId("a1");
    const add = vi.spyOn(runtime.deps.pendingCleanup, "add").mockRejectedValueOnce(new Error("the database is away"));
    expect(await report()).toBe(500);
    const { completedAt } = (await runtime.deps.jobs.find("job1"))!;
    expect(await report()).toBe(200);
    expect(add).toHaveBeenCalledTimes(2);
    expect(await runtime.deps.jobs.find("job1")).toMatchObject({ status: "completed", fileCount: 3, error: "1 of 4 entries failed", completedAt });
  });

  test("does not reopen a job that ends while the report is handled", async () => {
    const find = runtime.deps.metadata.find.bind(runtime.deps.metadata);
    vi.spyOn(runtime.deps.metadata, "find").mockImplementationOnce(async (id) => {
      expect(await request("POST", path, await bearer(), { status: "completed" })).toBe(200);
      return find(id);
    });
    expect(await request("POST", path, await bearer(), { status: "running" })).toBe(409);
    expect(await runtime.deps.jobs.find("job1")).toMatchObject({ status: "completed" });
  });
});

describe("the end that a run reports", () => {
  const path = "/api/internal/jobs/job1/status";
  const first = () => bearer();
  const second = () => bearer({ expiresAt: expiresAt + 60 });
  const report = async (token: Promise<string>, status: string, more: object = {}) => request("POST", path, await token, { status, ...more });
  const job = async () => (await runtime.deps.jobs.find("job1"))!;
  const change = async (fields: object) => runtime.deps.jobs.save({ ...(await job()), ...fields });

  test("is final for that run", async () => {
    expect(await report(first(), "failed", { error: "why" })).toBe(200);
    expect(await report(first(), "completed", { fileCount: 1 })).toBe(409);
    expect(await report(first(), "failed", { error: "another reason", permanent: true })).toBe(200);
    expect(await job()).toMatchObject({ status: "failed", error: "why" });
    expect((await job()).retryCount).toBeFalsy();
  });

  test("stays final when Serve starts the job again", async () => {
    await report(first(), "failed");
    await change({ status: "pending" });
    for (const status of ["running", "completed", "failed"]) expect(await report(first(), status), status).toBe(409);
    expect((await job()).status).toBe("pending");
    expect(await report(second(), "running")).toBe(200);
    expect(await report(first(), "completed")).toBe(409);
    expect(await report(second(), "completed", { fileCount: 3 })).toBe(200);
    expect(await job()).toMatchObject({ status: "completed", fileCount: 3 });
  });

  test("is not taken from a run that a later one has replaced", async () => {
    expect(await report(second(), "running")).toBe(200);
    for (const status of ["running", "completed", "failed"]) expect(await report(first(), status), status).toBe(409);
    expect(await job()).toMatchObject({ status: "running" });
  });

  test("still counts when Serve had given up on a silent run", async () => {
    await report(first(), "running");
    await change({ status: "failed", completedAt: Date.now(), error: "no progress", retryCount: 6 });
    expect(await report(first(), "running")).toBe(409);
    expect(await report(first(), "completed", { fileCount: 3 })).toBe(200);
    expect(await job()).toMatchObject({ status: "completed", fileCount: 3 });
  });

  test("keeps a job closed for a later run too, until Serve has started it again", async () => {
    await report(first(), "failed", { error: "disk full" });
    expect(await report(second(), "running")).toBe(409);
    expect(await job()).toMatchObject({ status: "failed", error: "disk full" });
    await change({ status: "pending" });
    expect(await report(second(), "running")).toBe(200);
  });

  test("is final for a silent run that reports a failure after Serve had given up", async () => {
    await report(first(), "running");
    await change({ status: "failed", completedAt: Date.now(), error: "no progress", retryCount: 6 });
    expect(await report(first(), "failed", { error: "disk full" })).toBe(200);
    expect((await job()).error).toBe("no progress");
    expect(await report(first(), "completed")).toBe(409);
  });

  test("is final for a verification too", async () => {
    await runtime.deps.metadata.save({ id: "a1", filename: "data.zip", contentType: "application/zip", size: 1, createdAt: 1, expiresAt: 0, integrity: "pending" }, 0);
    await runtime.deps.jobs.save({ id: "check1", assetId: "a1", type: "integrity-verification", status: "running", createdAt: 1, updatedAt: 1 });
    const token = await new RunGrantCodec(SECRET).bearer({ ...grant, kind: "verify", jobId: "check1" });
    const check = (body: object) => request("POST", "/api/internal/jobs/check1/status", token, body);
    expect(await check({ status: "failed" })).toBe(200);
    expect(await check({ status: "completed", sha256: "a".repeat(64) })).toBe(409);
    expect((await runtime.deps.metadata.find("a1"))?.integrity).toBe("pending");
  });
});
