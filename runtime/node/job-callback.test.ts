// What a status report from the extractor may change on a job and its asset.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const MINUTE = 60_000;

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let assetId: string;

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

  test("is not saved before the files left by a deleted asset are queued for cleanup, so the next report queues them", async () => {
    const { metadata, pendingCleanup } = runtime.deps;
    await metadata.delete(assetId);
    vi.spyOn(pendingCleanup, "add").mockRejectedValueOnce(new Error("database unavailable"));
    expect((await post({ status: "completed" })).status).toBe(500);
    await report({ status: "completed" });
    expect((await pendingCleanup.list(10)).map((p) => p.prefix)).toEqual([`assets/${assetId}/`]);
  });

  test("is not saved before a version has its site rules, so the next report stores them", async () => {
    const { deps } = runtime;
    const version = {
      id: "aaaabbbbccccdddd", assetId, version: 1, filename: "b.zip", contentType: "application/zip", size: 7,
      createdAt: Date.now(), type: "archive" as const, archiveFormat: "zip" as const, status: "extracting" as const,
    };
    await deps.versions.save(version);
    await deps.jobs.save({ ...(await job()), id: "jobofversion0001", versionId: version.id });
    const rules = "/a /b 301";
    await deps.storage.put(`assets/${assetId}/v/${version.id}/files/_redirects`, new Response(rules).body!, "text/plain", rules.length);
    vi.spyOn(deps.versions, "update").mockRejectedValueOnce(new Error("database unavailable"));
    expect((await post({ status: "completed", fileCount: 1 }, "jobofversion0001")).status).toBe(500);
    expect((await post({ status: "completed", fileCount: 1 }, "jobofversion0001")).status).toBe(200);
    expect(await deps.versions.find(version.id)).toMatchObject({ status: "ready", fileCount: 1, hosting: { redirects: [expect.anything()] } });
  });
});
