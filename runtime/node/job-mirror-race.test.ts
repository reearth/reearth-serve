// A job-status mirror write that lands after the asset was deleted must leave
// it deleted. Each test deletes the asset through the real route right after
// the writer has read it.
import { beforeEach, describe, expect, test, vi } from "vitest";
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

  describe.each(["completed", "failed"])("a final %s report", (status) => {
    const queued = async () => (await runtime.deps.pendingCleanup.list(10)).map(({ prefix }) => prefix);

    test("queues what the extractor wrote after a delete that the report did not see", async () => {
      deleteOnNextRead(assetId);
      const { pendingCleanup, storage } = runtime.deps;
      const remove = pendingCleanup.remove.bind(pendingCleanup);
      vi.spyOn(pendingCleanup, "remove").mockImplementationOnce(async (...args) => {
        await remove(...args);
        await storage.put(`assets/${assetId}/files/late.txt`, new Blob(["late"]).stream(), "text/plain", 4);
      });

      expect((await postStatus(assetId, { status })).status).toBe(200);
      await expectStillDeleted();
      expect(await queued()).toEqual([`assets/${assetId}/`]);
      await handleScheduled(runtime.deps);
      expect((await storage.list(`assets/${assetId}/`)).keys).toEqual([]);
    });

    test("queues it also when the first read fails", async () => {
      expect((await request("DELETE", `/api/v1/assets/${assetId}`, { headers: { "X-Session-Id": sessionId } })).status).toBe(204);
      await runtime.deps.jobs.save({ id: assetId, assetId, type: "archive-extraction", status: "running", createdAt: 1, updatedAt: 1 });
      vi.spyOn(runtime.deps.metadata, "find").mockRejectedValueOnce(new Error("database is locked"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});

      // A completion is saved whole or not at all, so the extractor sends it again.
      if (status === "completed") expect((await postStatus(assetId, { status })).status).toBe(500);
      expect((await postStatus(assetId, { status })).status).toBe(200);
      expect(await queued()).toEqual([`assets/${assetId}/`]);
      vi.restoreAllMocks();
    });

    test("queues only the prefix of the version that is gone", async () => {
      await runtime.deps.jobs.save({ id: "job-of-v1", assetId, versionId: "v1", type: "archive-extraction", status: "running", createdAt: 1, updatedAt: 1 });
      expect((await postStatus("job-of-v1", { status })).status).toBe(200);
      expect(await queued()).toEqual([`assets/${assetId}/v/v1/`]);
    });

    test("is answered with an error when the row cannot be read again, and queues once it can", async () => {
      deleteOnNextRead(assetId);
      const { metadata, pendingCleanup } = runtime.deps;
      const find = metadata.find;
      let reads = 0;
      metadata.find = async (id) => {
        if (deleteStatus !== undefined && reads++ === 0) throw new Error("database is locked");
        return find(id);
      };
      vi.spyOn(console, "error").mockImplementation(() => {});

      expect((await postStatus(assetId, { status })).status).toBe(500);
      expect(await pendingCleanup.list(10)).toEqual([]);
      expect((await postStatus(assetId, { status })).status).toBe(200);
      expect(await queued()).toEqual([`assets/${assetId}/`]);
      vi.restoreAllMocks();
    });

    test("queues nothing for an asset that is still there", async () => {
      expect((await postStatus(assetId, { status })).status).toBe(200);
      expect(await queued()).toEqual([]);
    });
  });

  test.each([["running", 409], ["completed", 200], ["failed", 409]])("a %s report of a superseded run queues what it wrote after the delete", async (status, answer) => {
    const { jobs, pendingCleanup } = runtime.deps;
    const job = (await jobs.find(assetId))!;
    await jobs.save({ ...job, status: "completed" });
    expect((await postStatus(assetId, { status })).status).toBe(answer);
    expect(await pendingCleanup.list(10)).toEqual([]);

    expect((await request("DELETE", `/api/v1/assets/${assetId}`, { headers: { "X-Session-Id": sessionId } })).status).toBe(204);
    await jobs.save({ ...job, status: "completed" });
    expect((await postStatus(assetId, { status })).status).toBe(answer);
    expect(await pendingCleanup.list(10)).toMatchObject([{ prefix: `assets/${assetId}/` }]);
    expect((await jobs.find(assetId))!.status).toBe("completed");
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
