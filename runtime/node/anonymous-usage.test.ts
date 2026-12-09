// Storage usage of anonymous (demo-mode) assets through the real routes, cron
// and SQLite stores (ADR-004).
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import type { PresignedUrlGenerator } from "../../core/asset/repository";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let sessionId: string;

const presignedUrls: PresignedUrlGenerator = {
  generatePutUrl: async () => "http://storage.invalid/put",
  createMultipartUpload: async () => "mpu",
  generateUploadPartUrl: async () => "http://storage.invalid/part",
  completeMultipartUpload: async () => {},
  abortMultipartUpload: async () => {},
};

beforeEach(() => {
  runtime = buildNodeRuntime({ SIGNING_SECRET: "x", ANONYMOUS_UPLOAD_ENABLED: "true" });
  runtime.deps.presignedUrls = presignedUrls;
  app = createApp(runtime.deps);
  sessionId = "";
});

afterEach(() => {
  vi.useRealTimers();
});

async function call(method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}): Promise<Response> {
  const res = await app.fetch(new Request(`http://localhost${path}`, {
    method,
    body,
    headers: { ...headers, ...(sessionId && { "X-Session-Id": sessionId }) },
  }));
  sessionId ||= res.headers.get("X-Session-Id") ?? "";
  return res;
}

async function upload(path: string, filename: string, size: number): Promise<Response> {
  const res = await call("POST", path, new Uint8Array(size).fill(97), {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "X-Filename": filename,
  });
  expect(res.status).toBe(201);
  return res;
}

async function uploadAsset(size: number): Promise<string> {
  const res = await upload("/api/v1/assets", "a.bin", size);
  return ((await res.json()) as { asset: { id: string } }).asset.id;
}

async function uploadVersion(assetId: string, size: number): Promise<string> {
  const res = await upload(`/api/v1/assets/${assetId}`, "v.bin", size);
  return ((await res.json()) as { version: { id: string } }).version.id;
}

async function presignedUpload(size: number): Promise<string> {
  const created = await call("POST", "/api/v1/assets/uploads", JSON.stringify({ filename: "p.bin", size }), {
    "Content-Type": "application/json",
  });
  expect(created.status).toBe(201);
  const { uploadId } = (await created.json()) as { uploadId: string };
  await runtime.deps.storage.put(
    `assets/${uploadId}/p.bin`,
    new Blob([new Uint8Array(size)]).stream(),
    "application/octet-stream",
    size,
  );
  const completed = await call("POST", `/api/v1/assets/uploads/${uploadId}/complete`);
  expect(completed.status).toBe(201);
  return uploadId;
}

async function anonymousUsage() {
  const usage = await runtime.deps.storageUsage.get("anonymous");
  return usage && { totalSize: usage.totalSize, assetCount: usage.assetCount };
}

async function expireEverything(): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + (runtime.deps.ttlSeconds + 60) * 1000 });
  await handleScheduled(runtime.deps);
}

describe("anonymous storage usage", () => {
  test("an anonymous upload counts under the anonymous scope", async () => {
    await uploadAsset(10);
    expect(await anonymousUsage()).toEqual({ totalSize: 10, assetCount: 1 });
  });

  test("a version uploaded onto an anonymous asset counts under the anonymous scope", async () => {
    const id = await uploadAsset(10);
    await uploadVersion(id, 7);
    expect((await anonymousUsage())?.totalSize).toBe(17);
  });

  test("a completed anonymous presigned upload counts under the anonymous scope", async () => {
    await presignedUpload(25);
    expect(await anonymousUsage()).toEqual({ totalSize: 25, assetCount: 1 });
  });

  test("deleting a version and then the asset brings the scope back to zero", async () => {
    const id = await uploadAsset(10);
    const versionId = await uploadVersion(id, 7);

    expect((await call("DELETE", `/api/v1/assets/${id}/versions/${versionId}`)).status).toBe(204);
    expect(await anonymousUsage()).toEqual({ totalSize: 10, assetCount: 1 });

    expect((await call("DELETE", `/api/v1/assets/${id}`)).status).toBe(204);
    expect(await anonymousUsage()).toEqual({ totalSize: 0, assetCount: 0 });
  });

  test("expiry cleanup takes expired anonymous assets and their versions off the scope", async () => {
    await uploadAsset(10);
    const versioned = await uploadAsset(20);
    await uploadVersion(versioned, 5);
    await presignedUpload(25);
    expect((await anonymousUsage())?.totalSize).toBe(60);

    await expireEverything();

    expect(await runtime.deps.metadata.find(versioned)).toBeNull();
    expect((await anonymousUsage())?.totalSize).toBe(0);
  });

  test("expiry cleanup takes an expired project asset off its project and workspace scopes", async () => {
    await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
    await runtime.deps.writes.createAsset({
      asset: {
        id: "0123456789abcdef", filename: "a.bin", contentType: "application/octet-stream",
        size: 40, createdAt: 0, expiresAt: Date.now() + 1000, projectId: "p1",
      },
      usageScopes: ["project:p1", "workspace:ws1"],
    });
    expect(await runtime.deps.storageUsage.get("project:p1")).toMatchObject({ totalSize: 40, assetCount: 1 });

    await expireEverything();

    for (const scope of ["project:p1", "workspace:ws1"]) {
      expect(await runtime.deps.storageUsage.get(scope)).toMatchObject({ totalSize: 0, assetCount: 0 });
    }
  });
});
