import { withDetail } from "../../core/errors.testing";
// Deleting a project through the real app, on the SQL stores and on the memory ones.
import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { siteFixture, USER, WORKSPACE_ID } from "../../adapters/memory/site-fixture";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { writeZip } from "../../adapters/memory/zip";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { createApp } from "../../core/app";
import type { PresignedUrlGenerator } from "../../core/asset/repository";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { sweepBlobs } from "../../core/blob/usecase";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import type { BucketName, CredentialId, ObjectKey, PutMeta } from "../../core/compat/model";
import { objectLayer } from "../../core/compat/layer";
import { resumableUploads } from "../../core/compat/upload";
import { KeyValueUploadSessionStore } from "../../core/kv/stores";
import type { Deps } from "../../core/types";
import { buildNodeRuntime } from "./deps";

const PROJECT = "doomed";
const BUCKET = "media" as BucketName;
const BYTES = new TextEncoder().encode("0123456789");

const presignedUrls: PresignedUrlGenerator = {
  generatePutUrl: async () => ({ url: "http://storage.invalid/put", headers: {} }),
  createMultipartUpload: async () => "mpu",
  generateUploadPartUrl: async () => "http://storage.invalid/part",
  completeMultipartUpload: async () => {},
  abortMultipartUpload: async () => {},
};

async function sqlDeps(): Promise<Deps> {
  const { deps } = buildNodeRuntime({ SIGNING_SECRET: "x".repeat(32) });
  const { scope } = await deps.tenancy.enter(null);
  await scope.admin!.workspaces.create({ id: WORKSPACE_ID, name: "W", createdAt: 0, updatedAt: 0 }, USER);
  return { ...deps, auth: (await siteFixture()).deps.auth, presignedUrls };
}

async function memoryDeps(): Promise<Deps> {
  const blobRefs = new SqlBlobRefStore(createSqliteClient());
  return (await siteFixture({
    role: "owner", deps: { uploadSessions: new KeyValueUploadSessionStore(new MemoryKeyValue()), presignedUrls, blobRefs },
  })).deps;
}

async function setup(makeDeps: () => Promise<Deps>) {
  const deps = await makeDeps();
  const { auth } = await siteFixture();
  const queued: unknown[] = [];
  deps.extractionQueue = { send: async (message) => { queued.push(message); } };
  const app = createApp(deps);
  await deps.projects.save({ id: PROJECT, name: "P", createdAt: 0, updatedAt: 0, ownerId: USER, workspaceId: WORKSPACE_ID });
  await deps.compat.insertBucket({ name: BUCKET, projectId: PROJECT, mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  await deps.compat.insertCredential({
    id: "c1" as CredentialId, projectId: PROJECT, bucket: BUCKET, role: "editor", clientEmail: "c1@example.test",
    publicJwk: {}, label: null, createdBy: USER, createdAt: 0, revokedAt: null,
  });
  const before = new Set((await deps.storage.list("")).keys);

  const call = async (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
    app.fetch(new Request(`https://example.test${path}`, { method, body, headers: { ...auth, "X-Project-Id": PROJECT, ...headers } }));
  const upload = () => call("POST", "/api/v1/assets", BYTES, { "X-Filename": "a.bin", "Content-Length": String(BYTES.length) });
  const deleteProject = () => call("DELETE", `/api/v1/projects/${PROJECT}`);
  const assets = async () => (await deps.metadata.list({ scope: { kind: "project", projectId: PROJECT } })).items
    .filter((a) => a.projectId === PROJECT);
  const newKeys = async () => (await deps.storage.list("")).keys.filter((key) => !before.has(key));

  /** Deletes `assetId`, if given, and the project when the next asset file has been stored or looked up, before its row is written. */
  function deleteDuring(operation: "put" | "head", assetId?: string) {
    const original = deps.storage[operation].bind(deps.storage) as (key: string, ...rest: unknown[]) => Promise<unknown>;
    let status: number | null = null;
    Object.assign(deps.storage, {
      [operation]: async (key: string, ...rest: unknown[]) => {
        const result = await original(key, ...rest);
        if (status === null && key.startsWith("assets/")) {
          if (assetId) await call("DELETE", `/api/v1/assets/${assetId}`);
          status = (await deleteProject()).status;
        }
        return result;
      },
    });
    return () => status;
  }

  /** The sweep deletes the bytes of an upload that got no row. */
  const sweep = () => sweepBlobs(
    { blobRefs: deps.blobRefs, storage: deps.storage, cache: new MemoryKeyValue() }, new SubrequestBudget(1000), Date.now() + 3 * BLOB_GRACE_MS,
  );

  async function expectNothingLeft() {
    await sweep();
    expect(await deps.projects.find(PROJECT)).toBeNull();
    expect(await assets()).toEqual([]);
    expect(await newKeys()).toEqual([]);
    expect(await deps.storageUsage.get(`project:${PROJECT}`)).toBeNull();
  }

  return { deps, call, upload, deleteProject, assets, newKeys, sweep, deleteDuring, expectNothingLeft, queued };
}

function compatClient(deps: Deps) {
  const service = {
    kind: "service" as const, id: "c1" as CredentialId, revokedAt: null,
    grant: { projectId: PROJECT, bucket: BUCKET, role: "editor" as const },
  };
  const layer = objectLayer(deps, service);
  return { layer, uploads: resumableUploads(deps, service, layer) };
}

const KEY = "a.bin" as ObjectKey;
const META: PutMeta = { contentType: "application/octet-stream", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null };
const stream = () => new Blob([BYTES]).stream();

describe.each([["sql", sqlDeps], ["memory", memoryDeps]] as const)("project delete (%s)", (_, makeDeps) => {
  test.each([["a permanent", 0], ["an expired", 1]])("is refused while the project has %s asset, and changes nothing", async (_, expiresAt) => {
    const f = await setup(makeDeps);
    const { asset } = (await (await f.upload()).json()) as { asset: { id: string } };
    await f.deps.metadata.update(asset.id, { expiresAt });
    const usage = await f.deps.storageUsage.get(`project:${PROJECT}`);

    const refused = await f.deleteProject();

    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual(withDetail("Project still has assets", 409, "project_not_empty"));
    expect((await f.call("GET", `/api/v1/projects/${PROJECT}`)).status).toBe(200);
    expect((await f.assets()).map((a) => a.id)).toEqual([asset.id]);
    expect(await f.deps.compat.listBuckets(PROJECT)).toHaveLength(1);
    expect(await f.deps.compat.listCredentials(PROJECT)).toHaveLength(1);
    expect(await f.deps.storageUsage.get(`project:${PROJECT}`)).toEqual(usage);
  });

  test("goes through once the last asset is deleted, with the compat rows and the usage counter", async () => {
    const f = await setup(makeDeps);
    const { asset } = (await (await f.upload()).json()) as { asset: { id: string } };
    expect((await f.call("DELETE", `/api/v1/assets/${asset.id}`)).status).toBe(204);

    expect((await f.deleteProject()).status).toBe(204);

    await f.expectNothingLeft();
    expect(await f.deps.compat.listBuckets(PROJECT)).toEqual([]);
    expect(await f.deps.compat.listCredentials(PROJECT)).toEqual([]);
    expect((await f.deleteProject()).status).toBe(404);
  });

  test("a direct upload that ends after the delete answers 404 and leaves nothing", async () => {
    const f = await setup(makeDeps);
    const deleted = f.deleteDuring("put");
    const res = await f.upload();
    expect(deleted()).toBe(204);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(withDetail("Project not found"));
    await f.expectNothingLeft();
  });

  test("a presigned upload completed after the delete answers 404 and leaves nothing", async () => {
    const f = await setup(makeDeps);
    const created = await f.call("POST", "/api/v1/assets/uploads", JSON.stringify({ filename: "p.bin", size: BYTES.length, sha256: createHash("sha256").update(BYTES).digest("hex") }), {
      "Content-Type": "application/json",
    });
    const { uploadId } = (await created.json()) as { uploadId: string };
    await f.deps.storage.put(`assets/${uploadId}/p.bin`, stream(), "application/octet-stream", BYTES.length);
    const deleted = f.deleteDuring("head");
    const res = await f.call("POST", `/api/v1/assets/uploads/${uploadId}/complete`);
    expect(deleted()).toBe(204);
    expect(res.status).toBe(404);
    await f.expectNothingLeft();
    expect(await f.deps.uploadSessions.find(uploadId)).toBeNull();
  });

  test("a presigned zip completed after the delete leaves neither the zip nor its index", { timeout: 60_000 }, async () => {
    const f = await setup(makeDeps);
    const zip = writeZip(Array.from({ length: 10_000 }, (_, i) => ({ name: `tiles/${i}/${"n".repeat(80)}.json`, data: BYTES })));
    const created = await f.call("POST", "/api/v1/assets/uploads", JSON.stringify({ filename: "p.zip", size: zip.byteLength, sha256: createHash("sha256").update(zip).digest("hex") }), {
      "Content-Type": "application/json",
    });
    const { uploadId } = (await created.json()) as { uploadId: string };
    await f.deps.storage.put(`assets/${uploadId}/p.zip`, new Blob([zip as BlobPart]).stream(), "application/zip", zip.byteLength);
    const createAsset = f.deps.writes.createAsset.bind(f.deps.writes);
    let stored: string[] = [];
    f.deps.recordAs = () => f.deps;
    f.deps.writes.createAsset = async (input) => {
      stored = await f.newKeys();
      expect((await f.deleteProject()).status).toBe(204);
      return createAsset(input);
    };
    const res = await f.call("POST", `/api/v1/assets/uploads/${uploadId}/complete`);
    expect(stored).toHaveLength(2);
    expect(res.status).toBe(404);
    await f.expectNothingLeft();
  });

  test("a compat object write that ends after the delete finds no bucket and leaves nothing", async () => {
    const f = await setup(makeDeps);
    const deleted = f.deleteDuring("put");
    const put = await compatClient(f.deps).layer.put(BUCKET, KEY, META, { stream: stream(), size: BYTES.length });
    expect(deleted()).toBe(204);
    expect(put).toEqual({ ok: false, error: { code: "no_such_bucket" } });
    await f.expectNothingLeft();
  });

  test("a version upload that ends after its asset and project are deleted answers 404 and leaves nothing", async () => {
    const f = await setup(makeDeps);
    const { asset } = (await (await f.upload()).json()) as { asset: { id: string } };
    const deleted = f.deleteDuring("put", asset.id);
    const res = await f.call("POST", `/api/v1/assets/${asset.id}`, BYTES, { "X-Filename": "b.zip", "Content-Length": String(BYTES.length) });
    expect(deleted()).toBe(204);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(withDetail("Asset not found"));
    expect((await f.deps.versions.findByAssetId(asset.id)).items).toEqual([]);
    expect(f.queued).toEqual([]);
    await f.expectNothingLeft();
  });

  test("a compat overwrite that ends after its asset and project are deleted finds no bucket and leaves nothing", async () => {
    const f = await setup(makeDeps);
    const { layer } = compatClient(f.deps);
    const put = () => layer.put(BUCKET, KEY, META, { stream: stream(), size: BYTES.length });
    expect((await put()).ok).toBe(true);
    const [{ id }] = await f.assets();
    const deleted = f.deleteDuring("put", id);
    expect(await put()).toEqual({ ok: false, error: { code: "no_such_bucket" } });
    expect(deleted()).toBe(204);
    expect((await f.deps.versions.findByAssetId(id)).items).toEqual([]);
    await f.expectNothingLeft();
  });

  test.each(["records", "bind"] as const)("a compat object write that fails at %s leaves no asset", async (step) => {
    const f = await setup(makeDeps);
    f.deps.compat[step] = async () => { throw new Error("down"); };
    const put = compatClient(f.deps).layer.put(BUCKET, KEY, META, { stream: stream(), size: BYTES.length });
    await expect(put).rejects.toThrow("down");
    expect(await f.assets()).toEqual([]);
    expect(await f.newKeys()).toEqual([]);
    expect((await f.deps.storageUsage.get(`project:${PROJECT}`))?.assetCount ?? 0).toBe(0);
  });

  test("a compat object write whose bind is stored but reported as failed does not remove a later write", async () => {
    const f = await setup(makeDeps);
    const { layer } = compatClient(f.deps);
    const later = new TextEncoder().encode("the later write");
    const bind = f.deps.compat.bind.bind(f.deps.compat);
    f.deps.compat.bind = async (...args) => {
      await bind(...args);
      expect((await layer.put(BUCKET, KEY, META, { stream: new Blob([later]).stream(), size: later.length })).ok).toBe(true);
      throw new Error("down");
    };
    await expect(layer.put(BUCKET, KEY, META, { stream: stream(), size: BYTES.length })).rejects.toThrow("down");
    const head = await layer.head(BUCKET, KEY);
    expect(head.ok && head.value.size).toBe(later.length);
    expect(await f.assets()).toHaveLength(1);
  });

  test("a compat object write whose bind arrives after it failed does not remove a later write", async () => {
    const f = await setup(makeDeps);
    const { layer } = compatClient(f.deps);
    const later = new TextEncoder().encode("the later write");
    const bind = f.deps.compat.bind.bind(f.deps.compat);
    const findBinding = f.deps.compat.findBinding.bind(f.deps.compat);
    f.deps.compat.bind = async (...args) => {
      f.deps.compat.bind = bind;
      f.deps.compat.findBinding = async (...key) => {
        f.deps.compat.findBinding = findBinding;
        const read = await findBinding(...key);
        await bind(...args);
        expect((await layer.put(BUCKET, KEY, META, { stream: new Blob([later]).stream(), size: later.length })).ok).toBe(true);
        return read;
      };
      throw new Error("down");
    };
    await expect(layer.put(BUCKET, KEY, META, { stream: stream(), size: BYTES.length })).rejects.toThrow("down");
    const head = await layer.head(BUCKET, KEY);
    expect(head.ok && head.value.size).toBe(later.length);
    expect(await f.assets()).toHaveLength(1);
  });

  test("a compat object write whose bucket is deleted before its claim leaves no asset", async () => {
    const f = await setup(makeDeps);
    const claim = f.deps.compat.claim.bind(f.deps.compat);
    f.deps.compat.claim = async (...args) => {
      await f.deps.compat.deleteBucket(PROJECT, BUCKET, 1);
      return claim(...args);
    };
    expect(await compatClient(f.deps).layer.put(BUCKET, KEY, META, { stream: stream(), size: BYTES.length })).toEqual({ ok: false, error: { code: "no_such_bucket" } });
    await f.sweep();
    expect(await f.assets()).toEqual([]);
    expect(await f.newKeys()).toEqual([]);
  });

  test("a resumable compat upload cannot commit after the delete and leaves no asset", async () => {
    const f = await setup(makeDeps);
    const { uploads } = compatClient(f.deps);
    const begun = await uploads.begin(BUCKET, KEY, META);
    if (!begun.ok) throw new Error(begun.error.code);
    const send = () => uploads.append(
      begun.value, BUCKET, { start: 0, size: BYTES.length, total: BYTES.length }, stream(), { crc32c: null, md5: null },
    );
    const deleted = f.deleteDuring("put");
    expect((await send()).ok).toBe(false);
    expect(deleted()).toBe(204);
    expect(await send()).toEqual({ ok: false, error: { code: "no_such_bucket" } });
    expect(await f.assets()).toEqual([]);
    expect((await f.newKeys()).filter((key) => key.startsWith("assets/"))).toEqual([]);
  });

  test("a bucket created after the delete answers 404 and leaves its name free", async () => {
    const f = await setup(makeDeps);
    const late = { name: "late" as BucketName, mount: null, createdAt: 0, defaultObjectAccess: "restricted" as const, upstream: null };
    const insertBucket = f.deps.compat.insertBucket.bind(f.deps.compat);
    let deleted: number | null = null;
    f.deps.compat.insertBucket = async (bucket) => {
      deleted ??= (await f.deleteProject()).status;
      return insertBucket(bucket);
    };
    const res = await f.call("POST", `/api/v1/projects/${PROJECT}/compat/buckets`, JSON.stringify({ name: late.name }), {
      "Content-Type": "application/json",
    });
    expect(deleted).toBe(204);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(withDetail("Project not found"));
    await f.deps.projects.save({ id: "other", name: "O", createdAt: 0, updatedAt: 0, ownerId: USER, workspaceId: WORKSPACE_ID });
    expect(await insertBucket({ ...late, projectId: "other" })).toBe(true);
    expect(await insertBucket({ ...late, projectId: "other" })).toBe(false);
  });

  test("uploads racing the delete leave either the project with its assets or neither", async () => {
    for (let deleteAt = 0; deleteAt < 6; deleteAt++) {
      const f = await setup(makeDeps);
      const requests = Array.from({ length: 6 }, (_, i) => (i === deleteAt ? f.deleteProject() : f.upload()));
      const statuses = (await Promise.all(requests)).map((r) => r.status);
      const deleted = statuses[deleteAt] === 204;
      const uploaded = statuses.filter((s) => s === 201).length;
      expect(uploaded, statuses.join()).toBe(deleted ? 0 : (await f.assets()).length);
      if (deleted) await f.expectNothingLeft();
      else expect(uploaded, statuses.join()).toBeGreaterThan(0);
    }
  });
});
