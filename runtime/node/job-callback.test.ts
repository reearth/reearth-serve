// What a status report from the extractor may change on a job and its asset.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import type { Job } from "../../shared/api";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const MINUTE = 60_000;

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let assetId: string;
let sessionId: string;

function post(body: object, jobId = assetId): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(`http://localhost/api/internal/jobs/${jobId}/status`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
  })));
}

async function report(body: object): Promise<void> {
  expect((await post(body)).status).toBe(200);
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

  describe("of a demo", () => {
    const versionId = "aaaabbbbccccdddd";
    const reportOnVersion = async (status: string, stored: boolean) => {
      const { deps } = runtime;
      const expiresAt = Date.now() + MINUTE;
      await deps.metadata.update(assetId, { expiresAt });
      if (stored) {
        await deps.versions.save({
          id: versionId, assetId, version: 1, filename: "b.zip", contentType: "application/zip", size: 7,
          createdAt: Date.now(), type: "archive", archiveFormat: "zip", status: "extracting",
        });
      }
      await deps.jobs.save({ ...(await job()), id: "jobofversion0001", versionId });
      expect((await post({ status }, "jobofversion0001")).status).toBe(200);
      return (await asset()).expiresAt - expiresAt;
    };

    test.each(["running", "completed"])("moves on a %s report for a version of it", async (status) => {
      expect(await reportOnVersion(status, true)).toBeGreaterThan(0);
    });

    test("moves on a running report whose version cannot be read", async () => {
      vi.spyOn(runtime.deps.versions, "find").mockRejectedValueOnce(new Error("database unavailable"));
      expect(await reportOnVersion("running", true)).toBeGreaterThan(0);
    });

    test.each(["running", "completed", "failed"])("stays on a %s report for a version that was deleted", async (status) => {
      expect(await reportOnVersion(status, false)).toBe(0);
    });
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
  test.each(["running", "failed"])("refuses a late %s report", async (status) => {
    await report({ status: "completed", fileCount: 3, extractedSize: 9 });
    const before = [await job(), await asset()];
    expect((await post({ status, error: "late", fileCount: 1 })).status).toBe(409);
    expect([await job(), await asset()]).toEqual(before);
  });

  test("stays as it is when it is reported completed again", async () => {
    await report({ status: "completed", fileCount: 3, extractedSize: 9 });
    const before = [await job(), await asset()];
    vi.useFakeTimers({ now: Date.now() + MINUTE, toFake: ["Date"] });
    try {
      await report({ status: "completed", fileCount: 1, extractedSize: 1, error: "late" });
    } finally {
      vi.useRealTimers();
    }
    expect([await job(), await asset()]).toEqual(before);
  });

  test("is answered with an error when the files left by a deleted asset cannot be queued for cleanup, and the next report queues them", async () => {
    const { metadata, pendingCleanup } = runtime.deps;
    await metadata.delete(assetId);
    vi.spyOn(pendingCleanup, "add").mockRejectedValueOnce(new Error("database unavailable"));
    expect((await post({ status: "completed" })).status).toBe(500);
    await report({ status: "completed" });
    expect((await pendingCleanup.list(10)).map((p) => p.prefix)).toEqual([`assets/${assetId}/`]);
  });

  test.each([
    ["the asset cannot be read", "metadata", "find"],
    ["the version cannot be read", "versions", "find"],
    ["the rows cannot be written", "writes", "saveJob"],
  ] as const)("is saved whole or not at all when %s", async (_, store, method) => {
    const { deps } = runtime;
    const versionId = "aaaabbbbccccdddd";
    await deps.versions.save({
      id: versionId, assetId, version: 1, filename: "b.zip", contentType: "application/zip", size: 7,
      createdAt: Date.now(), type: "archive", archiveFormat: "zip", status: "extracting",
    });
    await deps.jobs.save({ ...(await job()), id: "jobofversion0001", versionId });
    const rules = "/a /b 301";
    await deps.storage.put(`assets/${assetId}/v/${versionId}/files/_redirects`, new Response(rules).body!, "text/plain", rules.length);
    vi.spyOn(deps[store] as unknown as Record<string, () => Promise<unknown>>, method).mockRejectedValueOnce(new Error("database unavailable"));

    expect((await post({ status: "completed", fileCount: 1 }, "jobofversion0001")).status).toBe(500);
    expect((await deps.jobs.find("jobofversion0001"))!.status).not.toBe("completed");
    expect((await post({ status: "completed", fileCount: 1 }, "jobofversion0001")).status).toBe(200);
    expect(await deps.versions.find(versionId)).toMatchObject({ status: "ready", fileCount: 1, hosting: { redirects: [expect.anything()] } });
    expect((await deps.jobs.find("jobofversion0001"))!.status).toBe("completed");
  });

  test("still queues the cleanup of a deleted asset when that asset could not be read at first", async () => {
    const { metadata, pendingCleanup } = runtime.deps;
    await metadata.delete(assetId);
    vi.spyOn(metadata, "find").mockRejectedValueOnce(new Error("database unavailable"));
    expect((await post({ status: "completed" })).status).toBe(500);
    await report({ status: "completed" });
    expect((await pendingCleanup.list(10)).map((p) => p.prefix)).toEqual([`assets/${assetId}/`]);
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
    await runtime.deps.jobs.save({ ...(await job()), status: "pending" });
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
