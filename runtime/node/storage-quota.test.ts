import { withDetail } from "../../core/errors.testing";
import { gzipSync } from "node:zlib";
// Storage quotas and usage in the API through the real routes
// and SQLite stores (ADR-004).
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { accessToken, API_HOST, bearer, keyFor, multipart, onApi, type Fixture } from "../../adapters/memory/gcs-fixture";
import { writeZip } from "../../adapters/memory/zip";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import type { SqlClient } from "../../core/sql/port";
import { MIN_CHUNK_BYTES } from "../../core/compat/gcs/app";
import type { BucketName } from "../../core/compat/model";
import { QuotaExceeded } from "../../core/usage/quota";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { sweepBlobs } from "../../core/blob/usecase";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

// The runtime keeps its database client private; one test needs writes without a quota.
const database = vi.hoisted((): { client?: SqlClient } => ({}));
vi.mock("../../adapters/memory/sqlite-node", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../adapters/memory/sqlite-node")>();
  return {
    ...original,
    createSqliteClient: (...args: Parameters<typeof original.createSqliteClient>) =>
      (database.client = original.createSqliteClient(...args)),
  };
});

const SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const ISSUER = "https://issuer.example.test/";

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let owner: Record<string, string>;
let stranger: Record<string, string>;

const signIn = async (sub: string) => ({
  Authorization: `Bearer ${await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject(sub).setExpirationTime("1h").sign(SECRET)}`,
});

async function start(quotas: Record<string, string> = {}) {
  runtime = buildNodeRuntime({ BASE_URL: "https://localhost", SIGNING_SECRET: "x".repeat(32), ANONYMOUS_UPLOAD_ENABLED: "true", COMPAT_GCS_HOST: API_HOST, ...quotas });
  runtime.deps.presignedUrls = {
    generatePutUrl: async () => ({ url: "http://storage.invalid/put", headers: {} }),
    createMultipartUpload: async () => "mpu",
    generateUploadPartUrl: async () => "http://storage.invalid/part",
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
  };
  runtime.deps.auth = { issuer: ISSUER, jwks: (async () => SECRET) as unknown as JWTVerifyGetKey };
  app = createApp(runtime.deps);
  await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 1, updatedAt: 1, ownerId: "u1" });
}

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  owner = await signIn("u1");
  stranger = await signIn("u2");
  return () => { vi.restoreAllMocks(); };
});

type Shown = { id: string; storageUsage?: unknown };
type Json = { asset: Shown; version: Shown; project: Shown; workspace: Shown; projects: Shown[]; uploadId: string };
async function call(method: string, path: string, body?: BodyInit, headers: Record<string, string> = owner) {
  const res = await app.fetch(new Request(`http://localhost/api/v1${path}`, { method, body, headers, ...(body instanceof ReadableStream && { duplex: "half" }) } as RequestInit));
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as Json };
}

const upload = (size: number, { path = "/assets", project = "p1", headers = {} as Record<string, string>, fill = 0 } = {}) =>
  call("POST", path, new Uint8Array(size).fill(fill), {
    ...owner, "Content-Type": "application/octet-stream", "Content-Length": String(size), "X-Filename": "f.bin",
    ...(path === "/assets" && { "X-Project-Id": project }), ...headers,
  });
const zeros = (size: number) => createHash("sha256").update(new Uint8Array(size)).digest("hex");
/** `size` zero bytes, unless the body says otherwise. */
const openSession = (body: { filename: string; size: unknown; sha256?: string }) =>
  call("POST", "/assets/uploads", JSON.stringify({ sha256: zeros(typeof body.size === "number" && body.size > 0 && body.size < 1000 ? Math.floor(body.size) : 0), ...body }), { ...owner, "Content-Type": "application/json", "X-Project-Id": "p1" });
const arrive = (id: string, size: number) =>
  runtime.deps.storage.put(`assets/${id}/p.bin`, new Blob([new Uint8Array(size)]).stream(), "application/octet-stream", size);

const stored = async (prefix = "") => (await runtime.deps.storage.list(prefix)).keys;
const usage = async (scope = "project:p1") => {
  const counter = await runtime.deps.storageUsage.get(scope);
  return counter && [counter.totalSize, counter.assetCount];
};
/** Holds stored bytes back until `count` uploads have some, so all of them passed the early check. */
function meetInStorage(count: number): void {
  const put = runtime.deps.storage.put.bind(runtime.deps.storage);
  let open!: () => void;
  const all = new Promise<void>((resolve) => { open = resolve; });
  vi.spyOn(runtime.deps.storage, "put").mockImplementation(async (...args) => {
    const result = await put(...args);
    if (--count === 0) open();
    await all;
    return result;
  });
}
/** As when the quota is lowered, or a recount corrects a counter. */
const takeRoom = (size: number) => runtime.deps.storageUsage.increment("project:p1", size, 0);
/** Runs the sweep as it will run once refused bytes have waited out their grace period. */
const sweepLater = () =>
  sweepBlobs(runtime.deps, new SubrequestBudget(1000), Date.now() + BLOB_GRACE_MS + 60_000);
const REFUSED = { status: 413, body: withDetail("Storage quota exceeded for this project") };

describe("uploads against a project quota of 100 bytes", () => {
  beforeEach(() => start({ STORAGE_QUOTA_PROJECT_BYTES: "100" }));

  test("a direct upload over it is refused before anything is stored", async () => {
    const put = vi.spyOn(runtime.deps.storage, "put");
    const res = await upload(101);
    expect(res).toMatchObject(REFUSED);
    expect(res.body).toMatchObject({ code: "storage_quota_exceeded", status: res.status });
    expect(res.headers.get("Content-Type")).toBe("application/problem+json");
    expect(put).not.toHaveBeenCalled();
    expect((await upload(100)).status).toBe(201);
    expect(await usage()).toEqual([100, 1]);
  });

  test("of parallel uploads only those that fit are kept, and the sweep deletes the refused bytes", async () => {
    meetInStorage(8);
    const results = await Promise.all(Array.from({ length: 8 }, () => upload(40)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 413, 413, 413, 413, 413, 413]);
    expect(await usage()).toEqual([80, 2]);
    await sweepLater();
    expect(await stored()).toHaveLength(2);
  });

  test("a new version counts too, alone and in parallel, and the sweep deletes the refused bytes", async () => {
    const { body } = await upload(40);
    const path = `/assets/${body.asset.id}`;
    expect(await upload(61, { path })).toMatchObject(REFUSED);
    meetInStorage(5);
    const results = await Promise.all(Array.from({ length: 5 }, () => upload(25, { path })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 413, 413, 413]);
    expect(await usage()).toEqual([90, 1]);
    await sweepLater();
    expect(await stored()).toHaveLength(3);
  });

  test("a declared size that cannot fit gets no session", async () => {
    expect(await openSession({ filename: "p.bin", size: 101 })).toMatchObject(REFUSED);
    expect(await openSession({ filename: "p.zip", size: Number.MAX_SAFE_INTEGER })).toMatchObject(REFUSED);
    expect((await openSession({ filename: "p.bin", size: 100 })).status).toBe(201);
  });

  test("a declared version that cannot fit gets no session, and one that fits does", async () => {
    const { body } = await upload(60);
    const open = (size: number) => call("POST", `/assets/${body.asset.id}/uploads`, JSON.stringify({ filename: "p.bin", size, sha256: "0".repeat(64) }),
      { ...owner, "Content-Type": "application/json" });
    expect(await open(41)).toMatchObject(REFUSED);
    expect((await open(40)).status).toBe(201);
  });

  test("a file the client compresses gets a session while there is any room, and none once there is not", async () => {
    const large = { filename: "p.json", size: 1_000_000 };
    expect((await openSession(large)).body).toMatchObject({ contentEncoding: "gzip" });
    await upload(100);
    expect(await openSession(large)).toMatchObject(REFUSED);
  });

  test("a file too large for the client to compress is checked with its full size", async () => {
    expect(await openSession({ filename: "p.json", size: 1024 ** 3 + 1 })).toMatchObject(REFUSED);
    expect((await openSession({ filename: "p.json", size: 1024 ** 3 })).body).toMatchObject({ contentEncoding: "gzip" });
  });

  test.each([-1, 0.5, 2 ** 53, 1e300, "5"])("a session of size %j is a bad request", async (size) => {
    expect((await openSession({ filename: "p.bin", size })).status).toBe(400);
  });

  test("a session that declared less than what arrived is refused for its size, and counts nothing", async () => {
    await upload(60);
    const { uploadId } = (await openSession({ filename: "p.bin", size: 1 })).body;
    await arrive(uploadId, 30);
    for (let i = 0; i < 2; i++) expect((await call("POST", `/assets/uploads/${uploadId}/complete`)).status).toBe(422);
    expect(await usage()).toEqual([60, 1]);
  });

  test("a session whose room was taken before it completes is refused, stays open, and completes once there is room", async () => {
    const { uploadId } = (await openSession({ filename: "p.bin", size: 70 })).body;
    await arrive(uploadId, 70);
    await takeRoom(60);
    for (let i = 0; i < 2; i++) expect(await call("POST", `/assets/uploads/${uploadId}/complete`)).toMatchObject(REFUSED);
    expect(await runtime.deps.metadata.find(uploadId)).toBeNull();
    expect(await usage()).toEqual([60, 0]);
    expect(await stored()).toContain(`assets/${uploadId}/p.bin`);

    await takeRoom(-60);
    expect((await call("POST", `/assets/uploads/${uploadId}/complete`)).status).toBe(201);
    expect(await usage()).toEqual([70, 1]);
  });

  test("an open session holds the size it declared, for sessions and uploads alike, until it is completed", async () => {
    await upload(20);
    const { uploadId } = (await openSession({ filename: "p.bin", size: 50 })).body;
    expect(await openSession({ filename: "p.bin", size: 31 })).toMatchObject(REFUSED);
    expect(await upload(31)).toMatchObject(REFUSED);
    // Also when the early check had still found room.
    vi.spyOn(runtime.deps.storageUsage, "admitSession").mockResolvedValueOnce(null);
    expect(await openSession({ filename: "p.bin", size: 31 })).toMatchObject(REFUSED);

    await arrive(uploadId, 50);
    // Two at once, and one more: the hold ends once.
    await Promise.all([1, 2].map(() => call("POST", `/assets/uploads/${uploadId}/complete`)));
    expect((await call("POST", `/assets/uploads/${uploadId}/complete`)).status).toBe(404);
    expect(await usage()).toEqual([70, 2]);
    expect(await upload(31)).toMatchObject(REFUSED);
    expect((await upload(30)).status).toBe(201);
  });

  test("of 50 sessions that start at once only the one that fits is opened", async () => {
    vi.spyOn(runtime.deps.storageUsage, "admitSession").mockResolvedValue(null);
    const opened = await Promise.all(Array.from({ length: 50 }, () => openSession({ filename: "p.bin", size: 60 })));
    expect(opened.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of opened) if (r.status !== 201) expect(r).toMatchObject(REFUSED);
  });

  test("a session for a file the client compresses takes the room that is left, and no other finds any", async () => {
    await upload(20);
    const stored = gzipSync(new Uint8Array(5_000));
    const sha256 = createHash("sha256").update(stored).digest("hex");
    const { uploadId } = (await openSession({ filename: "p.json", size: 5_000, sha256 })).body;
    expect(await openSession({ filename: "p.json", size: 5_000 })).toMatchObject(REFUSED);
    expect(await upload(1)).toMatchObject(REFUSED);
    await runtime.deps.storage.put(`assets/${uploadId}/p.json`, new Blob([stored]).stream(), "application/json", stored.length, { contentEncoding: "gzip" });
    expect((await call("POST", `/assets/uploads/${uploadId}/complete`)).status).toBe(201);
    expect((await upload(80 - stored.length)).status).toBe(201);
  });

  test("a session for a new version holds room as well", async () => {
    const { asset } = (await upload(20)).body;
    const open = (size: number) => call("POST", `/assets/${asset.id}/uploads`, JSON.stringify({ filename: "p.bin", size, sha256: zeros(size) }), { ...owner, "Content-Type": "application/json" });
    expect((await open(50)).status).toBe(201);
    expect(await open(31)).toMatchObject(REFUSED);
    expect(await upload(31)).toMatchObject(REFUSED);
    expect((await upload(30)).status).toBe(201);
  });

  test("a session that is never completed holds its room until the sweep removes what it may have stored", async () => {
    const { uploadId } = (await openSession({ filename: "p.bin", size: 100 })).body;
    await arrive(uploadId, 100);
    await sweepLater();
    expect(await upload(1)).toMatchObject(REFUSED);
    await sweepBlobs(runtime.deps, new SubrequestBudget(1000), Date.now() + 2 * BLOB_GRACE_MS);
    expect(await stored()).toEqual([]);
    expect((await upload(100)).status).toBe(201);
  });

  test("a body longer or shorter than its Content-Length is refused and not counted", async () => {
    for (const declared of ["1", "50"]) {
      const res = await call("POST", "/assets", new Uint8Array(30), {
        ...owner, "Content-Length": declared, "X-Filename": "f.bin", "X-Project-Id": "p1",
      });
      expect(res.status, declared).toBe(400);
    }
    expect(await usage()).toBeNull();
    expect(await stored()).toEqual([]);
  });

  test.each([undefined, "-5", "0", "abc"])("a streamed body with Content-Length %j is a bad request", async (declared) => {
    const res = await call("POST", "/assets", new Blob([new Uint8Array(500)]).stream(), {
      ...owner, "X-Filename": "f.bin", "X-Project-Id": "p1", ...(declared && { "Content-Length": declared }),
    });
    expect(res.status).toBe(400);
    expect(await stored()).toEqual([]);
  });

  test("deleting one asset many times at once frees its bytes once", async () => {
    const kept = await upload(50);
    const gone = await upload(50);
    await Promise.all(Array.from({ length: 5 }, () => call("DELETE", `/assets/${gone.body.asset.id}`)));
    expect(await usage()).toEqual([50, 1]);
    expect((await upload(51)).status).toBe(413);
    expect((await upload(50)).status).toBe(201);
    expect((await call("GET", `/assets/${kept.body.asset.id}`)).status).toBe(200);
  });

  test("deleting one version many times at once frees its bytes once", async () => {
    const { body } = await upload(50);
    const version = (await upload(50, { path: `/assets/${body.asset.id}` })).body.version;
    const results = await Promise.all(Array.from({ length: 5 }, () => call("DELETE", `/assets/${body.asset.id}/versions/${version.id}`)));
    expect(results.filter((r) => r.status === 204).length).toBeGreaterThan(0);
    expect(results.every((r) => [204, 404].includes(r.status))).toBe(true);
    expect(await usage()).toEqual([50, 1]);
  });

  test("another project and anonymous uploads are not limited by it", async () => {
    await runtime.deps.projects.save({ id: "p2", name: "P2", createdAt: 1, updatedAt: 1, ownerId: "u1" });
    await upload(100);
    expect((await upload(100, { project: "p2" })).status).toBe(201);
    expect((await call("POST", "/assets", new Uint8Array(200), { "Content-Length": "200", "X-Filename": "f.bin" })).status).toBe(201);
  });
});

describe("uploads of bytes the project already holds, against a quota of 100 bytes", () => {
  const sha256 = (size: number, fill = 0) => createHash("sha256").update(new Uint8Array(size).fill(fill)).digest("hex");
  const declared = (size: number, options: Parameters<typeof upload>[1] = {}, fill = 0) =>
    upload(size, { ...options, fill, headers: { "X-Content-SHA256": sha256(size, fill) } });
  /** As if other uploads took the room after the early check. */
  const skipEarlyCheck = () => vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValue();
  const references = async (size: number) =>
    (await database.client!.execute("SELECT ref_count FROM blob_refs WHERE sha256 = ?1", [sha256(size)])).rows[0]?.ref_count;

  beforeEach(() => start({ STORAGE_QUOTA_PROJECT_BYTES: "100", BLOB_STORAGE_ENABLED: "true" }));

  test("each copy counts in full", async () => {
    await declared(40);
    expect((await declared(40)).status).toBe(201);
    expect(await references(40)).toBe(2);
    expect(await usage()).toEqual([80, 2]);
  });

  test.each(["/assets", "version"])("a refusal at %s is the same for a copy and for new bytes, and takes no reference", async (target) => {
    const first = await declared(60);
    const path = target === "version" ? `/assets/${first.body.asset.id}` : target;
    const early = [await declared(60, { path }), await declared(60, { path }, 1)];
    skipEarlyCheck();
    const late = [await declared(60, { path }), await declared(60, { path }, 1)];
    for (const refusal of [...early, ...late]) expect({ status: refusal.status, body: refusal.body }).toEqual(REFUSED);

    expect(await references(60)).toBe(1);
    expect(await usage()).toEqual([60, 1]);
    const blobKey = (await runtime.deps.metadata.find(first.body.asset.id))?.blobKey;
    expect(await runtime.deps.storage.head(blobKey!)).not.toBeNull();
  });

  test("a copy refused by the quota does not say so differently when the stored bytes went away meanwhile", async () => {
    await declared(60);
    skipEarlyCheck();
    const { blobRefs } = runtime.deps;
    const find = blobRefs.find.bind(blobRefs);
    vi.spyOn(blobRefs, "find").mockImplementationOnce(find).mockResolvedValue(null);
    const refusal = await declared(60);
    expect({ status: refusal.status, body: refusal.body }).toEqual(REFUSED);
  });

  test("a refused presigned completion of a copy keeps its own bytes and session, and shares the stored bytes once there is room", async () => {
    const { uploadId } = (await openSession({ filename: "p.zip", size: 40, sha256: sha256(40) })).body;
    await declared(40);
    await takeRoom(30);
    const key = `assets/${uploadId}/p.zip`;
    await runtime.deps.storage.put(key, new Blob([new Uint8Array(40)]).stream(), "application/zip", 40);

    skipEarlyCheck();
    expect(await call("POST", `/assets/uploads/${uploadId}/complete`)).toMatchObject(REFUSED);
    expect(await references(40)).toBe(1);
    expect(await runtime.deps.blobRefs.find(key)).toMatchObject({ state: "uploading" });
    expect(await runtime.deps.storage.head(key)).not.toBeNull();
    expect(await usage()).toEqual([70, 1]);

    runtime.deps.writes = new SqlAtomicWrites(database.client!);
    runtime.deps.recordAs = () => runtime.deps;
    expect((await call("POST", `/assets/uploads/${uploadId}/complete`)).status).toBe(201);
    expect(await references(40)).toBe(2);
    expect(await runtime.deps.blobRefs.find(key)).toMatchObject({ state: "retired" });
    expect(await usage()).toEqual([110, 2]);
  });
});

describe("a presigned zip whose directory is large enough for an index", () => {
  const zip = writeZip(Array.from({ length: 1024 }, (_, i) => ({ name: `f${i}`, data: new Uint8Array(0), commentPadding: 1024 })));
  const body = { filename: "p.zip", size: zip.length, sha256: createHash("sha256").update(zip).digest("hex") };
  const indexes = async () => (await stored()).filter((key) => key.endsWith("/_archive/container.v1"));
  async function begin(target: string) {
    await start({ STORAGE_QUOTA_PROJECT_BYTES: String(zip.length + 10) });
    const first = target === "a version" ? (await upload(5)).body.asset.id : null;
    const { uploadId } = (await (first
      ? call("POST", `/assets/${first}/uploads`, JSON.stringify(body), { ...owner, "Content-Type": "application/json" })
      : openSession(body))).body;
    const key = first ? `assets/${first}/v/${uploadId}/p.zip` : `assets/${uploadId}/p.zip`;
    await runtime.deps.storage.put(key, new Blob([zip as BlobPart]).stream(), "application/zip", zip.length);
    return () => call("POST", `/assets/uploads/${uploadId}/complete`);
  }

  test.each(["an asset", "a version"])("%s refused by the quota writes no index, and completes once there is room", async (target) => {
    const complete = await begin(target);
    await takeRoom(20);
    expect(await complete()).toMatchObject(REFUSED);
    expect(await indexes()).toEqual([]);
    await takeRoom(-20);
    expect((await complete()).status).toBe(201);
    expect(await indexes()).toHaveLength(1);
  });

  test.each(["an asset", "a version"])("%s whose upload can no longer be used is gone, and not over the quota", async (target) => {
    const complete = await begin(target);
    await takeRoom(20);
    const [key] = (await stored()).filter((k) => k.endsWith("/p.zip"));
    await runtime.deps.blobRefs.giveUp([key], key.split("/").at(-2)!, Date.now());
    expect((await complete()).status).toBe(404);
  });

  test.each(["an asset", "a version"])("%s that another request completes while a refusal is settled is the answer", async (target) => {
    const complete = await begin(target);
    const { storageUsage, blobRefs } = runtime.deps;
    vi.spyOn(storageUsage, "admit").mockRejectedValueOnce(new QuotaExceeded("project"));
    const find = blobRefs.find.bind(blobRefs);
    vi.spyOn(blobRefs, "find").mockImplementationOnce(async (key) => {
      const before = await find(key);
      expect((await complete()).status).toBe(201);
      return before;
    });
    expect((await complete()).status).toBe(201);
  });

  test.each(["an asset", "a version"])("%s that another request completed first is the answer, although it took the last room", async (target) => {
    const complete = await begin(target);
    const { storageUsage } = runtime.deps;
    const admit = storageUsage.admit.bind(storageUsage);
    vi.spyOn(storageUsage, "admit").mockImplementationOnce(async (...args) => {
      expect((await complete()).status).toBe(201);
      return admit(...args);
    });
    expect((await complete()).status).toBe(201);
    expect(await indexes()).toHaveLength(1);
  });
});

test("the anonymous quota is shared by every anonymous session", async () => {
  await start({ STORAGE_QUOTA_ANONYMOUS_BYTES: "100" });
  const anonymous = () => call("POST", "/assets", new Uint8Array(60), { "Content-Length": "60", "X-Filename": "f.bin" });
  expect((await anonymous()).status).toBe(201);
  expect(await anonymous()).toMatchObject({ status: 413, body: withDetail("Storage quota exceeded for anonymous uploads") });
});

test("anonymous sessions have a limit of their own, so that they cannot use up the room of others", async () => {
  await start({ STORAGE_QUOTA_ANONYMOUS_BYTES: "100" });
  const open = (size: number) => call("POST", "/assets/uploads", JSON.stringify({ filename: "p.bin", size, sha256: zeros(size) }), { "Content-Type": "application/json" });
  const send = (size: number) => call("POST", "/assets", new Uint8Array(size), { "Content-Length": String(size), "X-Filename": "f.bin" });
  const REFUSED_ANONYMOUS = { status: 413, body: withDetail("Storage quota exceeded for anonymous uploads") };
  for (let i = 0; i < 4; i++) expect((await open(22)).status).toBe(201);
  expect(await open(13)).toMatchObject(REFUSED_ANONYMOUS);
  expect((await send(60)).status).toBe(201);
  expect(await send(41)).toMatchObject(REFUSED_ANONYMOUS);
  expect((await open(12)).status).toBe(201);
});

test("a refused session leaves no multipart upload in the store", async () => {
  await start({ STORAGE_QUOTA_ANONYMOUS_BYTES: "240" });
  const abort = vi.spyOn(runtime.deps.presignedUrls!, "abortMultipartUpload");
  const open = () => call("POST", "/assets/uploads", JSON.stringify({ filename: "p.bin", size: 60, partCount: 2 }), { "Content-Type": "application/json" });
  for (let i = 0; i < 4; i++) expect((await open()).status).toBe(201);
  expect(abort).not.toHaveBeenCalled();
  // As if others took the room after the early check.
  vi.spyOn(runtime.deps.storageUsage, "admitSession").mockResolvedValueOnce(null);
  expect((await open()).status).toBe(413);
  expect(abort).toHaveBeenCalledTimes(1);
  // The early check itself does not start one.
  const create = vi.spyOn(runtime.deps.presignedUrls!, "createMultipartUpload");
  expect((await open()).status).toBe(413);
  expect(create).not.toHaveBeenCalled();
});

test("a session that cannot be saved gives its room back", async () => {
  await start({ STORAGE_QUOTA_PROJECT_BYTES: "100" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(runtime.deps.uploadSessions, "save").mockRejectedValueOnce(new Error("down"));
  expect(await openSession({ filename: "p.bin", size: 60 })).toMatchObject({ status: 500, body: { code: "internal_error" } });
  expect((await openSession({ filename: "p.bin", size: 60 })).status).toBe(201);
});

test("the workspace quota adds up its projects", async () => {
  await start({ STORAGE_QUOTA_WORKSPACE_BYTES: "100" });
  const { workspace } = (await call("POST", "/workspaces", JSON.stringify({ name: "W" }), { ...owner, "Content-Type": "application/json" })).body;
  for (const id of ["a", "b"]) await runtime.deps.projects.save({ id, name: id, createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: workspace.id });
  expect((await upload(60, { project: "a" })).status).toBe(201);
  expect(await upload(60, { project: "b" })).toMatchObject({ status: 413, body: withDetail("Storage quota exceeded for this workspace") });

  expect((await call("GET", `/workspaces/${workspace.id}`)).body.workspace.storageUsage).toMatchObject({ totalSize: 60, assetCount: 1 });
  const hidden = await call("GET", `/workspaces/${workspace.id}`, undefined, stranger);
  expect(hidden.status).toBe(404);
  expect(JSON.stringify(hidden.body)).not.toContain("storageUsage");
});

// Every chunk of a resumable upload but the last has a minimum size, so the numbers here count units.
const UNIT = MIN_CHUNK_BYTES / 16;
describe("the storage-compatible API against a project quota of 100 units", () => {
  let gcs: Fixture;
  let auth: Record<string, string>;
  const object = (name: string, size: number) =>
    onApi(gcs, `/upload/storage/v1/b/media/o?uploadType=multipart&name=${name}`, {
      method: "POST", ...withAuth(multipart({ name }, "a".repeat(size * UNIT))),
    });
  const withAuth = (init: { headers: Record<string, string>; body: string }) => ({ ...init, headers: { ...init.headers, ...auth } });

  beforeEach(async () => {
    await start({ STORAGE_QUOTA_PROJECT_BYTES: String(100 * UNIT) });
    await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: "ws1" });
    await runtime.deps.compat.insertBucket({ name: "media" as BucketName, projectId: "p1", mount: null, upstream: null, createdAt: 1, defaultObjectAccess: "restricted" });
    gcs = { app, compat: runtime.deps.compat } as unknown as Fixture;
    auth = bearer(await accessToken(gcs, await keyFor(gcs, "editor")));
  });

  test("a new object and an overwrite over it answer the API's own 413 and leave no bytes", async () => {
    expect((await object("a.txt", 60)).status).toBe(200);
    const before = await stored();
    for (const name of ["b.txt", "a.txt"]) {
      const res = await object(name, 41);
      expect(res.status, name).toBe(413);
      expect(await res.json()).toMatchObject({ error: { code: 413, message: "Storage quota exceeded for this project." } });
    }
    expect(await stored()).toEqual(before);
    expect(await usage()).toEqual([60 * UNIT, 1]);
    expect((await object("b.txt", 40)).status).toBe(200);
  });

  const begin = (name: string) =>
    onApi(gcs, `/upload/storage/v1/b/media/o?uploadType=resumable&name=${name}`, { method: "POST", headers: auth });
  const resumable = async (name: string) => {
    const session = new URL((await begin(name)).headers.get("Location")!);
    return (range: string) => {
      const [, first, last, total] = /^(?:\*|(\d+)-(\d+))\/(.*)$/.exec(range)!;
      const [start, end] = [Number(first ?? 0) * UNIT, last === undefined ? 0 : (Number(last) + 1) * UNIT];
      const body = "b".repeat(end - start);
      const sent = `${body ? `${start}-${end - 1}` : "*"}/${total === "*" ? total : Number(total) * UNIT}`;
      return onApi(gcs, session.pathname + session.search, {
        method: "PUT", ...(body && { body }), headers: { ...auth, "Content-Length": String(body.length), "Content-Range": `bytes ${sent}` },
      });
    };
  };

  test("the bytes of an unfinished resumable upload count, for others too, until it ends", async () => {
    const put = await resumable("r.bin");
    expect((await put("0-69/*")).status).toBe(308);
    const other = await resumable("s.bin");
    expect((await other("0-39/*")).status).toBe(413);
    expect((await object("a.txt", 31)).status).toBe(413);
    // Also when the early check had still found room, and then no bytes are left.
    const before = await stored();
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValueOnce();
    expect((await other("0-39/*")).status).toBe(413);
    expect(await stored()).toEqual(before);
    expect((await object("a.txt", 30)).status).toBe(200);

    expect((await put("*/70")).status).toBe(200);
    expect(await usage()).toEqual([100 * UNIT, 2]);
    expect((await onApi(gcs, "/storage/v1/b/media/o/r.bin", { method: "DELETE", headers: auth })).status).toBe(204);
    expect((await object("b.txt", 70)).status).toBe(200);
  });

  test("a resumable upload whose room went away is refused at its commit, and commits on retry once there is room", async () => {
    const put = await resumable("r.bin");
    expect((await put("0-69/*")).status).toBe(308);
    // As when the quota is lowered, or a recount corrects a counter.
    await runtime.deps.storageUsage.increment("project:p1", 60 * UNIT, 0);
    const store = vi.spyOn(runtime.deps.storage, "put");
    expect((await put("*/70")).status).toBe(413);
    expect(store).not.toHaveBeenCalled();
    // Refused by the write itself, after its bytes were copied: the next tries copy nothing.
    vi.spyOn(runtime.deps.storageUsage, "admit").mockResolvedValueOnce();
    for (let i = 0; i < 3; i++) expect((await put("*/70")).status).toBe(413);
    expect(store).toHaveBeenCalledTimes(1);
    expect(await usage()).toEqual([60 * UNIT, 0]);
    await runtime.deps.storageUsage.decrement("project:p1", 60 * UNIT, 0);
    expect((await put("*/70")).status).toBe(200);
    expect(await usage()).toEqual([70 * UNIT, 1]);
  });

  test.each([
    ["a request without bytes", "*/70"],
    ["the last chunk, sent again,", "50-69/70"],
  ])("%s gets the object when another request finished the upload first", async (_, range) => {
    const put = await resumable("r.bin");
    expect((await put("0-49/*")).status).toBe(308);
    if (range.startsWith("*")) expect((await put("50-69/*")).status).toBe(308);
    const { compat } = runtime.deps;
    const find = compat.findUpload.bind(compat);
    vi.spyOn(compat, "findUpload").mockImplementationOnce(async (id) => {
      const session = await find(id);
      expect((await put(range)).status).toBe(200);
      return session;
    });
    expect((await put(range)).status).toBe(200);
    expect(await usage()).toEqual([70 * UNIT, 1]);
  });

  test("a request that finishes an upload is asked to wait while another one is at it", async () => {
    const put = await resumable("r.bin");
    expect((await put("0-69/*")).status).toBe(308);
    const store = runtime.deps.storage.put.bind(runtime.deps.storage);
    let second = 0;
    vi.spyOn(runtime.deps.storage, "put").mockImplementationOnce(async (...args) => {
      const full = vi.spyOn(runtime.deps.storageUsage, "admit").mockRejectedValue(new Error("asked for room"));
      second = (await put("*/70")).status;
      full.mockRestore();
      return store(...args);
    });
    expect((await put("*/70")).status).toBe(200);
    expect(second).toBe(503);
  });

  test("a chunk that no longer fits is refused before it is staged, and accepted once there is room", async () => {
    expect((await object("a.txt", 40)).status).toBe(200);
    const put = await resumable("r.bin");
    expect((await put("0-49/*")).status).toBe(308);
    const staged = await stored("compat-staging/");
    const refused = await put("50-60/61");
    expect(refused.status).toBe(413);
    expect(await refused.text()).toContain("Storage quota exceeded for this project");
    expect(await stored("compat-staging/")).toEqual(staged);
    expect((await onApi(gcs, "/storage/v1/b/media/o/a.txt", { method: "DELETE", headers: auth })).status).toBe(204);
    expect((await put("50-60/61")).status).toBe(200);
    expect(await usage()).toEqual([61 * UNIT, 1]);
  });

  test("a full project gets no resumable upload", async () => {
    expect((await object("a.txt", 100)).status).toBe(200);
    expect((await begin("r.bin")).status).toBe(413);
  });
});

describe("usage", () => {
  beforeEach(() => start());

  test("a project shows its usage, null before its first upload, and only to those who may read it", async () => {
    expect((await call("GET", "/projects/p1")).body.project.storageUsage).toBeNull();
    await upload(30);
    expect((await call("GET", "/projects/p1")).body.project).toMatchObject({
      id: "p1", storageUsage: { totalSize: 30, assetCount: 1, updatedAt: expect.any(Number) },
    });
    const hidden = await call("GET", "/projects/p1", undefined, stranger);
    expect(hidden.status).toBe(404);
    expect(JSON.stringify(hidden.body)).not.toContain("storageUsage");
    expect((await call("GET", "/projects")).body.projects[0]).not.toHaveProperty("storageUsage");
  });

  test.each(["projects", "workspaces"])("the counter of one of the %s is read while its row is, so it adds no round trip", async (table) => {
    const { workspace } = (await call("POST", "/workspaces", JSON.stringify({ name: "W" }), { ...owner, "Content-Type": "application/json" })).body;
    const client = database.client!;
    const execute = client.execute.bind(client);
    const order: string[] = [];
    vi.spyOn(client, "execute").mockImplementation(async (sql, args) => {
      const read = /FROM (projects|workspaces|storage_usage)\b/.exec(sql)?.[1];
      order.push(`${read} asked`);
      const result = await execute(sql, args);
      await new Promise((resolve) => setImmediate(resolve));
      order.push(`${read} answered`);
      return result;
    });
    expect((await call("GET", table === "projects" ? "/projects/p1" : `/workspaces/${workspace.id}`)).status).toBe(200);
    expect(order).toContain("storage_usage asked");
    expect(order.indexOf("storage_usage asked")).toBeLessThan(order.indexOf(`${table} answered`));
  });

  test("the scheduled run fills in a counter that was never written", async () => {
    await runtime.deps.writes.createAsset({ asset: {
      id: "0123456789abcdef", filename: "f.bin", contentType: "text/plain", size: 12, createdAt: 1, expiresAt: 0, projectId: "p1",
    } });
    expect(await usage()).toBeNull();
    await handleScheduled(runtime.deps);
    expect(await usage()).toEqual([12, 1]);
  });
});
