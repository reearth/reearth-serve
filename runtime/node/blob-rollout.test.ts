// BLOB_STORAGE_ENABLED on the Node runtime (ADR-017, Rollout): off, on, and
// off again over rows of both kinds, through the real routes.
import { createHash } from "node:crypto";
import { beforeEach, expect, test } from "vitest";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { storeCredentials } from "../../adapters/memory/service-fixture";
import type { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip } from "../../adapters/memory/zip";
import { createApp } from "../../core/app";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { sweepBlobs } from "../../core/blob/usecase";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { objectLayer } from "../../core/compat/layer";
import type { BucketName, CredentialId, ObjectKey } from "../../core/compat/model";
import { MAX_RETRIES } from "../../core/job/retry-budget";
import { runCron } from "./cron";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const text = (s: string) => new TextEncoder().encode(s);
const BUCKET = "media" as BucketName;

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let sessionId = "";
let vouched: boolean;

const storage = () => runtime.deps.storage as MemoryFileStorage;
const keys = async (prefix: string) => (await storage().list(prefix)).keys;
const blobStorage = (on: boolean) => { runtime.deps.blobStorageEnabled = on; };

async function call(method: string, path: string, body?: Uint8Array | object, headers: Record<string, string> = {}): Promise<Response> {
  const raw = body instanceof Uint8Array;
  return app.fetch(new Request(`http://localhost${path}`, {
    method,
    ...(body !== undefined && { body: raw ? body as BodyInit : JSON.stringify(body) }),
    headers: { ...(body !== undefined && !raw && { "Content-Type": "application/json" }), ...(sessionId && { "X-Session-Id": sessionId }), ...headers },
  }));
}

function upload(path: string, name: string, data: Uint8Array, declared = sha256(data)): Promise<Response> {
  return call("POST", path, data, {
    "Content-Type": "application/octet-stream", "Content-Length": String(data.byteLength), "X-Filename": name, "X-Content-SHA256": declared,
  });
}

async function direct(name: string, data: Uint8Array): Promise<string> {
  const res = await upload("/api/v1/assets", name, data);
  expect(res.status).toBe(201);
  return ((await res.json()) as { asset: { id: string } }).asset.id;
}

async function version(assetId: string, name: string, data: Uint8Array): Promise<string> {
  const res = await upload(`/api/v1/assets/${assetId}`, name, data);
  expect(res.status).toBe(201);
  return ((await res.json()) as { version: { id: string } }).version.id;
}

/** A presigned upload of `data`, `declared` or with its true hash. */
async function presigned(name: string, data: Uint8Array, partCount: number, declared = sha256(data)): Promise<{ id: string; res: Response }> {
  const id = await begin(name, data, partCount, declared);
  return { id, res: await complete(id) };
}

const complete = (id: string) => call("POST", `/api/v1/assets/uploads/${id}/complete`, { parts: [{ partNumber: 1, etag: "e" }] });

async function begin(name: string, data: Uint8Array, partCount: number, declared = sha256(data)): Promise<string> {
  const created = await call("POST", "/api/v1/assets/uploads", { filename: name, size: data.byteLength, partCount, sha256: declared, contentEncoding: "identity" });
  expect(created.status).toBe(201);
  const { uploadId: id } = (await created.json()) as { uploadId: string };
  await storage().put(`assets/${id}/${name}`, new Blob([data as BlobPart]).stream(), "application/octet-stream", data.byteLength);
  return id;
}

async function read(id: string, path: string): Promise<string> {
  const res = await call("GET", `/files/${id}/${path}`);
  expect(res.status, `${id}/${path}`).toBe(200);
  return res.text();
}

const compat = () => objectLayer(runtime.deps, {
  kind: "service", id: "cred" as CredentialId, grant: { projectId: "p1", bucket: BUCKET, role: "editor" }, revokedAt: null,
});
const compatPut = (key: string, data: Uint8Array) => compat().put(BUCKET, key as ObjectKey,
  { contentType: "text/plain", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
  { stream: new Blob([data as BlobPart]).stream(), size: data.byteLength });

const sweep = (now: number) => sweepBlobs({ blobRefs: runtime.deps.blobRefs, storage: storage(), cache: new MemoryKeyValue() }, new SubrequestBudget(1000), now);

/** One upload of each kind. All declare their hash. */
async function uploadAll(tag: string) {
  const zip = new Uint8Array(writeZip([{ name: "a.txt", data: text(`entry ${tag}`) }]));
  const plain = await direct("f.txt", text(`direct ${tag}`));
  const archive = await direct("site.zip", zip);
  const versioned = await direct("f.txt", text(`first ${tag}`));
  const versionId = await version(versioned, "f.txt", text(`second ${tag}`));
  vouched = true;
  const single = await presigned("f.txt", text(`single ${tag}`), 1);
  vouched = false;
  const multipart = await presigned("f.txt", text(`multipart ${tag}`), 2);
  expect([single.res.status, multipart.res.status]).toEqual([201, 201]);
  expect(await compatPut(`k-${tag}`, text(`compat ${tag}`))).toMatchObject({ ok: true });
  return { tag, plain, archive, versioned, versionId, single: single.id, multipart: multipart.id };
}
type Uploaded = Awaited<ReturnType<typeof uploadAll>>;

async function readAll({ tag, ...ids }: Uploaded) {
  expect(await read(ids.plain, "f.txt")).toBe(`direct ${tag}`);
  expect(await read(ids.archive, "a.txt")).toBe(`entry ${tag}`);
  expect(await read(ids.versioned, "f.txt")).toBe(`second ${tag}`);
  expect(await read(ids.versionId, "f.txt")).toBe(`second ${tag}`);
  expect(await read(ids.single, "f.txt")).toBe(`single ${tag}`);
  expect(await read(ids.multipart, "f.txt")).toBe(`multipart ${tag}`);
  const listed = await call("GET", `/api/v1/assets/${ids.archive}/files`);
  expect(await listed.text()).toContain("a.txt");
}

async function removeAll(ids: Uploaded) {
  expect((await call("DELETE", `/api/v1/assets/${ids.versioned}/versions/${ids.versionId}`)).status).toBe(204);
  expect(await read(ids.versioned, "f.txt")).toBe(`first ${ids.tag}`);
  // Expired rather than deleted: the cron takes it.
  await runtime.deps.metadata.update(ids.single, { expiresAt: Date.now() - 1000 });
  for (const id of [ids.plain, ids.archive, ids.versioned, ids.multipart]) {
    expect((await call("DELETE", `/api/v1/assets/${id}`)).status).toBe(204);
  }
  await compat().delete(BUCKET, `k-${ids.tag}` as ObjectKey);
}

const blobKeyOf = async (id: string) => (await runtime.deps.metadata.find(id))?.blobKey;
const newJobs = async () => (await ((await call("GET", "/api/v1/jobs")).json() as Promise<{ jobs: { type: string; status: string }[] }>)).jobs
  .filter((j) => j.type.startsWith("integrity-") && j.status !== "completed");

/** Nothing here that the release before ADR-017 does not know. */
async function expectNothingNew(ids: Uploaded) {
  for (const id of [ids.plain, ids.archive, ids.versioned, ids.single, ids.multipart]) expect(await blobKeyOf(id)).toBeUndefined();
  expect((await runtime.deps.versions.find(ids.versionId))?.blobKey).toBeUndefined();
  expect(await newJobs()).toEqual([]);
}

beforeEach(async () => {
  runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", INTEGRITY_BACKFILL_ENABLED: "true" });
  runtime.deps.presignedUrls = {
    generatePutUrl: async (key) => ({ url: `https://store.example/${key}`, headers: {} }),
    createMultipartUpload: async () => "mp",
    generateUploadPartUrl: async (key) => key,
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
  };
  // The hash R2 reports for an object put through a URL that signed one.
  const head = storage().head.bind(storage());
  storage().head = async (key) => {
    const found = await head(key);
    return found && !vouched ? { ...found, sha256: undefined } : found;
  };
  vouched = false;
  await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "w1" });
  await runtime.deps.compat.insertBucket({ name: BUCKET, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "public", upstream: null });
  await storeCredentials(runtime.deps.compat, ["cred"], { bucket: BUCKET });
  app = createApp(runtime.deps);
  sessionId = "";
  const seed = await upload("/api/v1/assets", "seed.txt", text("seed"));
  sessionId = seed.headers.get("X-Session-Id")!;
  await call("DELETE", `/api/v1/assets/${((await seed.json()) as { asset: { id: string } }).asset.id}`);
});

test("off by default: every upload is stored as before ADR-017, with the hashes the store confirmed", async () => {
  const ids = await uploadAll("off");
  await expectNothingNew(ids);
  expect(await keys("blobs/")).toEqual([]);
  await readAll(ids);

  expect(await runtime.deps.metadata.find(ids.plain)).toMatchObject({ sha256: sha256(text("direct off")), integrity: "verified" });
  expect(await runtime.deps.metadata.find(ids.single)).toMatchObject({ sha256: sha256(text("single off")), integrity: "verified" });
  const unconfirmed = await runtime.deps.metadata.find(ids.multipart);
  expect(unconfirmed?.sha256).toBeUndefined();
  expect(unconfirmed?.integrity).toBeUndefined();
  await version(ids.multipart, "f.txt", text("multipart off"));

  // The backfill is configured, and stays off with blob storage.
  await runCron(runtime);
  await expectNothingNew(ids);

  await removeAll(ids);
  await runCron(runtime);
  await sweep(Date.now() + 3 * BLOB_GRACE_MS);
  expect(await keys("")).toEqual([]);
});

test("off: a wrong declared hash is still refused, on a direct upload and on a single PUT", async () => {
  const wrong = "ab".repeat(32);
  expect((await upload("/api/v1/assets", "f.txt", text("x"), wrong)).status).toBe(422);
  vouched = true;
  expect((await presigned("f.txt", text("x"), 1, wrong)).res.status).toBe(422);
  await sweep(Date.now() + 3 * BLOB_GRACE_MS);
  expect(await keys("")).toEqual([]);
});

test("on, then off again: rows of both kinds are read, verified, deleted and swept", async () => {
  const before = await uploadAll("same");
  blobStorage(true);
  const during = await uploadAll("same2");
  const duplicate = await direct("f.txt", text("direct same2"));
  expect(await blobKeyOf(during.plain)).toMatch(/^blobs\//);
  expect(await blobKeyOf(duplicate)).toBe(await blobKeyOf(during.plain));
  // Still to be hashed or completed when the setting goes off, with a blob to switch to.
  expect(await newJobs()).toHaveLength(1);
  await direct("held.txt", text("multipart same2"));
  const open = await begin("f.txt", text("direct same2"), 1);

  blobStorage(false);
  vouched = true;
  expect((await complete(open)).status).toBe(201);
  vouched = false;
  expect(await runtime.deps.metadata.find(open)).toMatchObject({ integrity: "verified" });
  expect(await blobKeyOf(open)).toBeUndefined();
  const stored = await keys("blobs/");
  const after = await uploadAll("same2".slice(0, 5));
  await runCron(runtime);
  expect(await runtime.deps.metadata.find(during.multipart)).toMatchObject({ integrity: "verified", sha256: sha256(text("multipart same2")) });
  expect(await blobKeyOf(during.multipart)).toBeUndefined();
  await expectNothingNew(after);
  expect(await keys("blobs/")).toEqual(stored);
  for (const ids of [before, during, after]) await readAll(ids);

  await removeAll(during);
  expect(await read(duplicate, "f.txt")).toBe("direct same2");
  await removeAll(before);
  await runtime.deps.metadata.update(after.single, { expiresAt: Date.now() - 1000 });
  await runCron(runtime);
  await sweep(Date.now() + 3 * BLOB_GRACE_MS);
  expect(await keys("blobs/")).toHaveLength(2);
  expect(await read(duplicate, "f.txt")).toBe("direct same2");
  expect(await read(after.plain, "f.txt")).toBe("direct same2");
  expect(await runtime.deps.metadata.find(after.single)).toBeNull();
});

test("a verification that ran out of retries says so to a new version, until its job is retried", async () => {
  blobStorage(true);
  const { id } = await presigned("f.txt", text("first"), 2);
  const refusal = async () => {
    const res = await upload(`/api/v1/assets/${id}`, "f.txt", text("second"));
    return { status: res.status, ...(await res.json() as { code?: string; detail?: string }) };
  };
  const job = (await runtime.deps.jobs.findForAsset(id, "integrity-verification"))!;
  expect(await refusal()).toMatchObject({ status: 409, code: "upload_under_verification" });

  await runtime.deps.jobs.save({ ...job, status: "failed", retryCount: MAX_RETRIES });
  expect(await refusal()).toMatchObject({ status: 409, code: "upload_under_verification" });
  await runtime.deps.jobs.save({ ...job, status: "failed", retryCount: MAX_RETRIES + 1 });
  const stopped = await refusal();
  expect(stopped).toMatchObject({ status: 409, code: "verification_stopped" });
  expect(stopped.detail).toContain(job.id);

  expect((await call("POST", `/api/v1/jobs/${job.id}/retry`)).status).toBe(200);
  await runCron(runtime);
  await version(id, "f.txt", text("second"));
});
