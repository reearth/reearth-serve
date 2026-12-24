// A job-status mirror write that lands after the asset was deleted must leave
// it deleted. Each test deletes the asset through the real route right after
// the writer has read it.
import { beforeEach, describe, expect, test } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let sessionId: string;
let assetId: string;
let deleteStatus: number | undefined;

async function request(method: string, path: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, { method, ...init }));
}

function postStatus(jobId: string, body: object): Promise<Response> {
  return request("POST", `/api/internal/jobs/${jobId}/status`, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
  });
}

function deleteOnNextRead(id: string) {
  const metadata = runtime.deps.metadata;
  const find = metadata.find.bind(metadata);
  let armed = true;
  metadata.find = async (wanted) => {
    const found = await find(wanted);
    if (armed && wanted === id && found) {
      armed = false;
      const res = await request("DELETE", `/api/v1/assets/${id}`, { headers: { "X-Session-Id": sessionId } });
      deleteStatus = res.status;
    }
    return found;
  };
}

async function expectStillDeleted() {
  expect(deleteStatus).toBe(204);
  expect(await runtime.deps.metadata.find(assetId)).toBeNull();
  expect((await request("GET", `/api/v1/assets/${assetId}`)).status).toBe(404);
}

beforeEach(async () => {
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  app = createApp(runtime.deps);
  deleteStatus = undefined;
  const bytes = new TextEncoder().encode("archive root.zip");
  const res = await request("POST", "/api/v1/assets", {
    body: bytes,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(bytes.byteLength),
      "X-Filename": "root.zip",
    },
  });
  expect(res.status).toBe(201);
  sessionId = res.headers.get("X-Session-Id")!;
  assetId = ((await res.json()) as { asset: { id: string } }).asset.id;
  await runtime.deps.metadata.setProtection(assetId, { access: "restricted" });
});

describe("a job-status mirror write after the asset was deleted", () => {
  test.each(["running", "completed", "failed"])("a %s status callback leaves the asset deleted", async (status) => {
    deleteOnNextRead(assetId);
    expect((await postStatus(assetId, { status, fileCount: 2, extractedSize: 9 })).status).toBe(200);
    await expectStillDeleted();
  });

  test("the cron failing a job past its retry budget leaves the asset deleted", async () => {
    runtime.deps.extractionStuckThresholdMs = -1000;
    const job = (await runtime.deps.jobs.find(assetId))!;
    await runtime.deps.jobs.save({ ...job, status: "failed", retryCount: 5 });
    deleteOnNextRead(assetId);

    await handleScheduled(runtime.deps);

    expect((await runtime.deps.jobs.find(assetId))!.status).toBe("failed");
    await expectStillDeleted();
  });

  test("the cron reconciling a stuck asset leaves it deleted", async () => {
    expect((await postStatus(assetId, { status: "running" })).status).toBe(200);
    const job = (await runtime.deps.jobs.find(assetId))!;
    await runtime.deps.jobs.save({ ...job, status: "completed" });
    deleteOnNextRead(assetId);

    await handleScheduled(runtime.deps);

    await expectStillDeleted();
  });
});
