// What an extraction or an upload through the storage-compatible API can leave
// behind once its asset, bucket or project is gone (ADR-000), through the real
// routes, cron and SQLite stores.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { objectLayer } from "../../core/compat/layer";
import type { BucketName, CredentialId, ObjectKey, UploadId } from "../../core/compat/model";
import type { BindingKey } from "../../core/compat/repository";
import { resumableUploads } from "../../core/compat/upload";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Longer than a job may go without a report before the cron takes it back. */
const STUCK = 25 * HOUR;

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let session: Record<string, string>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  vi.spyOn(console, "log").mockImplementation(() => {});
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  app = createApp(runtime.deps);
  session = {};
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const tick = () => handleScheduled(runtime.deps);
const keys = async (prefix = "") => (await runtime.deps.storage.list(prefix)).keys;
const write = (key: string) => runtime.deps.storage.put(key, new Response("x").body!, "text/plain", 1);

async function api(method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) {
  const res = await app.fetch(new Request(`http://localhost${path}`, { method, body, headers: { ...session, ...headers } }));
  if (res.headers.get("X-Session-Id")) session = { "X-Session-Id": res.headers.get("X-Session-Id")! };
  return res;
}

async function uploadTar(path = "/api/v1/assets") {
  const res = await api("POST", path, "archive", { "Content-Type": "application/x-tar", "Content-Length": "7", "X-Filename": "a.tar" });
  expect(res.status).toBe(201);
  return await res.json() as { asset: { id: string }; version?: { id: string; jobId: string } };
}

const report = (jobId: string, body: object) =>
  api("POST", `/api/internal/jobs/${jobId}/status`, JSON.stringify(body), { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` });

describe("an extraction that outlives its asset or version", () => {
  test.each([0, 5])("its output is deleted although it died without a final report, after %i retries", async (retryCount) => {
    const { asset } = await uploadTar();
    await report(asset.id, { status: "running" });
    await runtime.deps.jobs.save({ ...(await runtime.deps.jobs.find(asset.id))!, retryCount });
    expect((await api("DELETE", `/api/v1/assets/${asset.id}`)).status).toBe(204);
    await write(`assets/${asset.id}/files/late.txt`);

    later(STUCK);
    await tick();
    await tick();
    expect(await keys(`assets/${asset.id}/`)).toEqual([]);
  });

  test("a version's output is deleted, and its asset and the other version are left alone", async () => {
    const { asset } = await uploadTar();
    const kept = (await uploadTar(`/api/v1/assets/${asset.id}`)).version!;
    const gone = (await uploadTar(`/api/v1/assets/${asset.id}`)).version!;
    await runtime.deps.metadata.update(asset.id, { expiresAt: 0 });
    for (const id of [asset.id, kept.jobId]) await report(id, { status: "completed", fileCount: 1 });
    await report(gone.jobId, { status: "running" });
    await write(`assets/${asset.id}/files/root.txt`);
    await write(`assets/${asset.id}/v/${kept.id}/files/kept.txt`);
    expect((await api("DELETE", `/api/v1/assets/${asset.id}/versions/${gone.id}`)).status).toBe(204);
    await write(`assets/${asset.id}/v/${gone.id}/files/late.txt`);

    later(STUCK);
    await tick();
    await tick();
    expect(await keys(`assets/${asset.id}/v/${gone.id}/`)).toEqual([]);
    expect(await keys(`assets/${asset.id}/`)).toEqual(expect.arrayContaining([
      `assets/${asset.id}/files/root.txt`, `assets/${asset.id}/v/${kept.id}/files/kept.txt`,
    ]));
  });

  test("a deleted version 0 leaves nothing, and the later version keeps its files", async () => {
    runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true", ORIGINAL_VERSIONS: "on" });
    app = createApp(runtime.deps);
    const { asset } = await uploadTar();
    const kept = (await uploadTar(`/api/v1/assets/${asset.id}`)).version!;
    await runtime.deps.metadata.update(asset.id, { expiresAt: 0 });
    for (const id of [asset.id, kept.jobId]) await report(id, { status: "completed", fileCount: 1 });
    await write(`assets/${asset.id}/v/${kept.id}/files/kept.txt`);
    const { versions } = await (await api("GET", `/api/v1/assets/${asset.id}/versions`)).json() as { versions: { id: string; version: number }[] };
    const original = versions.find((v) => v.version === 0)!;
    expect((await api("DELETE", `/api/v1/assets/${asset.id}/versions/${original.id}`)).status).toBe(204);

    // Started by a delivery that the delete overtook, and then stopped without a report.
    await write(`assets/${asset.id}/files/late.txt`);
    await runtime.deps.jobs.save({ ...(await runtime.deps.jobs.find(asset.id))!, status: "running" });
    later(STUCK);
    await tick();
    await tick();
    const left = await keys(`assets/${asset.id}/`);
    expect(left).toContain(`assets/${asset.id}/v/${kept.id}/files/kept.txt`);
    expect(left.filter((key) => !key.startsWith(`assets/${asset.id}/v/${kept.id}/`))).toEqual([]);
  });

  test("a job with nothing left to run keeps the files of an asset that is still there", async () => {
    const { asset } = await uploadTar();
    await runtime.deps.metadata.update(asset.id, { expiresAt: 0 });
    const { archiveFormat: _, ...row } = (await runtime.deps.metadata.find(asset.id))!;
    vi.spyOn(runtime.deps.metadata, "find").mockResolvedValue(row);
    await write(`assets/${asset.id}/files/a.txt`);

    later(STUCK);
    await tick();
    await tick();
    expect((await runtime.deps.jobs.find(asset.id))!.status).toBe("failed");
    expect(await keys(`assets/${asset.id}/files/`)).toEqual([`assets/${asset.id}/files/a.txt`]);
  });

  test("a final report whose job row is gone still has its output deleted", async () => {
    const { asset } = await uploadTar();
    await report(asset.id, { status: "failed", error: "stopped" });
    later(2 * HOUR);
    await tick();
    expect(await runtime.deps.jobs.find(asset.id)).toBeNull();
    await write(`assets/${asset.id}/_archive/_log.txt`);

    expect((await report(asset.id, { status: "failed", error: "asset expired" })).status).toBe(404);
    await tick();
    expect(await keys(`assets/${asset.id}/`)).toEqual([]);
  });

  test("a report for a missing job never queues the files of an asset that exists", async () => {
    const { asset } = await uploadTar();
    await runtime.deps.jobs.delete(asset.id);
    const before = await keys();

    expect((await report(asset.id, { status: "failed" })).status).toBe(404);
    expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);
    await tick();
    expect(await keys()).toEqual(before);
  });
});

describe("a resumable upload whose bucket or project is deleted", () => {
  const bucket = "media" as BucketName;
  const service = {
    kind: "service" as const, id: "cred" as CredentialId, revokedAt: null, grant: { projectId: "p1", bucket, role: "editor" as const },
  };
  const uploads = () => resumableUploads(runtime.deps, service, objectLayer(runtime.deps, service));

  async function staged(): Promise<UploadId> {
    await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
    await recreate();
    const begun = await uploads().begin(bucket, "k" as ObjectKey, {
      contentType: "text/plain", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null,
    });
    if (!begun.ok) throw new Error(begun.error.code);
    const chunk = { start: 0, size: 3, total: null };
    expect((await uploads().append(begun.value, bucket, chunk, new Response("abc").body, { crc32c: null, md5: null })).ok).toBe(true);
    expect(await keys("compat-staging/")).toHaveLength(1);
    return begun.value;
  }

  const recreate = () =>
    runtime.deps.compat.insertBucket({ name: bucket, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  const removals: [string, () => Promise<unknown>][] = [
    ["bucket", () => runtime.deps.compat.deleteBucket("p1", bucket, Date.now())],
    ["project", async () => {
      await runtime.deps.projects.delete("p1");
      await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
    }],
  ];

  test.each(removals)("%s: the staged chunks are deleted and the session cannot go on, even under a new bucket of that name", async (_, remove) => {
    const id = await staged();
    await remove();
    await recreate();
    const rest = await uploads().append(id, bucket, { start: 3, size: 1, total: 4 }, new Response("d").body, { crc32c: null, md5: null });
    expect(rest.ok).toBe(false);

    await tick();
    expect(await keys("compat-staging/")).toEqual([]);
    expect(await runtime.deps.compat.findUpload(id)).toBeNull();
    expect(await keys("assets/")).toEqual([]);
  });

  test.each(removals)("%s: an upload that is being finished does not land in a new bucket of that name", async (_, remove) => {
    const id = await staged();
    const update = runtime.deps.compat.updateUpload.bind(runtime.deps.compat);
    vi.spyOn(runtime.deps.compat, "updateUpload").mockImplementationOnce(async (...args) => {
      const sealed = await update(...args);
      await remove();
      await recreate();
      return sealed;
    });
    const done = await uploads().append(id, bucket, { start: 3, size: 1, total: 4 }, new Response("d").body, { crc32c: null, md5: null });
    expect(done.ok).toBe(false);
    expect(await runtime.deps.compat.findBinding(bucket, "k" as BindingKey)).toBeNull();

    later(HOUR);
    await tick();
    expect(await keys()).toEqual([]);
    expect(await runtime.deps.compat.findUpload(id)).toBeNull();
  });
});
