import { paginationQuerySchema } from "../../shared/openapi";
import { expectProblem, withDetail } from "../errors.testing";
// Presigned upload of a new version (ADR-005), through the HTTP routes and
// the real SQL stores. The store that signs URLs is replaced by one that lets
// the test put bytes where a client would.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fixture, memberTenancy } from "../../adapters/memory/fixture";
import { MemoryJobQueue } from "../../adapters/memory/memory-queue";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip } from "../../adapters/memory/zip";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { EventRecorder } from "../../adapters/sql/events";
import { recordingStores } from "../../adapters/sql/recording-stores";
import { SqlCleanupPendingStore, SqlJobStore, SqlProjectStore, SqlStorageUsageStore } from "../../adapters/sql/stores";
import { blobScopeFor, sweepBlobs } from "../blob/usecase";
import { SubrequestBudget } from "../cleanup/usecase";
import { thumbnailFilename } from "../thumbnail/sizes";
import { handleQueue } from "../extraction/handler";
import { KeyValueUploadSessionStore } from "../kv/stores";
import type { Member } from "../member/model";
import type { MemberStore } from "../member/repository";
import type { SqlClient } from "../sql/port";
import type { Deps } from "../types";
import type { PresignedUrlGenerator } from "./repository";
import type { AssetMetadata } from "./model";
import { completeVersionUpload, isVersionUploadSession } from "./usecase";

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const text = (s: string) => new TextEncoder().encode(s);
const SESSION = "0123456789abcdef";
const ASSET = "aaaaaaaaaaaaaaaa";
const ISSUER = "https://issuer.example.test/";
const TOKEN_KEY = text("a-test-secret-that-is-long-enough-32");

async function bearer(sub: string): Promise<Record<string, string>> {
  const jwt = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject(sub).setExpirationTime("1h").sign(TOKEN_KEY);
  return { Authorization: `Bearer ${jwt}` };
}

let sql: SqlClient;
let storage: MemoryFileStorage;
let queue: MemoryJobQueue<never>;
let deps: Deps;
let app: Awaited<ReturnType<typeof fixture>>["app"];
let role: Member["role"] | null;
let multipart: Map<string, { key: string; parts: Uint8Array[] }>;

let completing: Promise<void> = Promise.resolve();

const presigned: PresignedUrlGenerator = {
  generatePutUrl: async (key) => ({ url: `https://store.test/${key}`, headers: {} }),
  createMultipartUpload: async (key) => {
    const id = `mp-${multipart.size}`;
    multipart.set(id, { key, parts: [] });
    return id;
  },
  generateUploadPartUrl: async (key, id, n) => `https://store.test/${key}?uploadId=${id}&partNumber=${n}`,
  // One at a time, as a store completes: a second attempt sees the finished object and a spent upload ID.
  completeMultipartUpload: (key, id) => (completing = completing.catch(() => {}).then(async () => {
    const upload = multipart.get(id);
    if (!upload || upload.key !== key) throw new Error("NoSuchUpload");
    await put(key, Buffer.concat(upload.parts));
    multipart.delete(id);
  })),
  abortMultipartUpload: async (_key, id) => { multipart.delete(id); },
};

async function put(key: string, data: Uint8Array): Promise<void> {
  await storage.put(key, new Blob([data as BlobPart]).stream(), "application/octet-stream", data.byteLength);
}

beforeEach(async () => {
  sql = createSqliteClient();
  storage = new MemoryFileStorage();
  queue = new MemoryJobQueue();
  multipart = new Map();
  role = "editor";
  const projects = new SqlProjectStore(sql);
  await projects.save({ id: "p1", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u9", workspaceId: "w1" });
  const members: MemberStore = {
    find: async (workspaceId, userId) =>
      role && workspaceId === "w1" && userId === "u1" ? { workspaceId, userId, role, createdAt: 0, updatedAt: 0 } : null,
    list: async () => ({ members: [] }), listForCaller: async () => [],
  };
  const f = await fixture({
    ...recordingStores(sql, new EventRecorder(sql, { webhooks: false })), blobStorageEnabled: true,
    jobs: new SqlJobStore(sql), projects, storage, blobRefs: new SqlBlobRefStore(sql), storageUsage: new SqlStorageUsageStore(sql),
    pendingCleanup: new SqlCleanupPendingStore(sql), uploadSessions: new KeyValueUploadSessionStore(new MemoryKeyValue()),
    presignedUrls: presigned, extractionQueue: queue, verificationQueue: queue, tenancy: memberTenancy(members),
    auth: { issuer: ISSUER, jwks: (async () => TOKEN_KEY) as unknown as JWTVerifyGetKey },
    anonymousUploadEnabled: true, siteHostSuffix: ".site.test",
  });
  ({ app, deps } = f);
  await seedAsset();
});

async function seedAsset(over: Partial<AssetMetadata> = {}): Promise<void> {
  const asset: AssetMetadata = {
    id: ASSET, filename: "first.txt", contentType: "text/plain", size: 5, createdAt: 1, expiresAt: 0, sessionId: SESSION, ...over,
  };
  await put(`assets/${asset.id}/${asset.filename}`, text("first"));
  await deps.writes.createAsset({ asset, usageScopes: ["anonymous"] });
}

const anonymous = { "X-Session-Id": SESSION };

async function start(body: Record<string, unknown>, headers: Record<string, string> = anonymous, id = ASSET) {
  const { sessions } = deps;
  await sessions.save({ id: SESSION, createdAt: 1 } as never, 3600);
  await sessions.save({ id: "fedcba9876543210", createdAt: 1 } as never, 3600);
  return app.request(`/api/v1/assets/${id}/uploads`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ contentType: "text/plain", ...body }),
  });
}

async function finish(uploadId: string, parts?: unknown[], headers: Record<string, string> = anonymous) {
  return app.request(`/api/v1/assets/uploads/${uploadId}/complete`, {
    method: "POST", headers: { ...headers, ...(parts && { "Content-Type": "application/json" }) },
    ...(parts && { body: JSON.stringify({ parts }) }),
  });
}

async function upload(name: string, data: Uint8Array, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await start({ filename: name, size: data.byteLength, contentEncoding: "identity", sha256: sha256(data), ...extra });
  expect(res.status).toBe(201);
  const { uploadId } = await res.json() as { uploadId: string };
  await put(`assets/${ASSET}/v/${uploadId}/${name}`, data);
  return uploadId;
}

/** The object is gone once the ledger's sweep has run past every grace period. */
async function swept(key: string): Promise<boolean> {
  await sweepBlobs(deps, new SubrequestBudget(1000), Date.now() + 3 * 24 * 3600 * 1000);
  return (await storage.head(key)) === null;
}

const served = async (id: string, name: string) => (await app.request(`/files/${id}/${name}`)).text();

const DATA = text("declared bytes");

/** A store that keeps the hash a single PUT was signed with. */
function storeReports(hash: string | undefined) {
  const head = storage.head.bind(storage);
  vi.spyOn(storage, "head").mockImplementation(async (key) => {
    const found = await head(key);
    return found && { ...found, sha256: hash };
  });
}

function withHash(computed: string) {
  deps.containers = {
    archiveExtractorAvailable: true, thumbnailGeneratorAvailable: false, integrityVerifierAvailable: true,
    launchArchiveExtractor: vi.fn(async () => {}), generateThumbnails: vi.fn(),
    verifyIntegrity: vi.fn(async () => ({ sha256: computed })),
  } as never;
}
const drain = () => handleQueue(queue.receive(), deps);

const keyOf = (id: string, name: string) => `assets/${ASSET}/v/${id}/${name}`;
const removeVersion = (id: string) => app.request(`/api/v1/assets/${ASSET}/versions/${id}`, { method: "DELETE", headers: anonymous });
const usage = async () => (await deps.storageUsage.get("anonymous"))?.totalSize;

/** Holds the next `createVersion` at the door: `reached` resolves when it is there, `release` lets it in. */
function pauseWrite() {
  const write = deps.writes.createVersion.bind(deps.writes);
  let arrive!: () => void, release!: () => void;
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  const go = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(deps.writes, "createVersion").mockImplementationOnce(async (input) => { arrive(); await go; return write(input); });
  return { reached, release };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("a session bound to an asset", () => {
  test("completing it adds a version and leaves the asset and its first upload in place", async () => {
    const id = await upload("second.txt", text("second"));
    const res = await finish(id);
    expect(res.status).toBe(201);
    const body = await res.json() as { version: { id: string; version: number; assetId: string }; url: string };
    expect(body.version).toMatchObject({ id, version: 1, assetId: ASSET, filename: "second.txt", size: 6 });
    expect(body.version).not.toHaveProperty("blobKey");
    expect(await served(ASSET, "second.txt")).toBe("second");
    expect(await deps.metadata.find(id)).toBeNull();
    expect((await deps.metadata.find(ASSET))?.filename).toBe("first.txt");
    expect(await deps.storageUsage.get("anonymous")).toMatchObject({ totalSize: 11, assetCount: 1 });
  });

  test.each(["ended", "still stored"])("a second completion answers the same and counts the version once, its session %s", async (state) => {
    const id = await upload("second.txt", text("second"));
    const session = await deps.uploadSessions.find(id);
    const first = await (await finish(id)).json();
    expect(await deps.uploadSessions.find(id)).toBeNull();
    if (state === "still stored") await deps.uploadSessions.save(session!, 60);
    const again = await finish(id);
    expect(again.status).toBe(201);
    expect(await again.json()).toMatchObject(first as object);
    expect(await deps.versions.count(ASSET)).toBe(1);
    expect((await deps.storageUsage.get("anonymous"))?.totalSize).toBe(11);
  });

  test("two completions at once write one version, and both succeed", async () => {
    const id = await upload("second.txt", text("second"));
    const responses = await Promise.all([finish(id), finish(id), finish(id)]);
    expect(responses.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(await deps.versions.count(ASSET)).toBe(1);
    expect((await deps.storageUsage.get("anonymous"))?.totalSize).toBe(11);
  });

  test("uploads of one asset overlap: each gets its own number, in completion order, and the list pages by it", async () => {
    const ids = await Promise.all(Array.from({ length: 7 }, (_, i) => upload("n.txt", text(`body ${i}`))));
    await Promise.all(ids.map((id) => finish(id)));
    const listed: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await deps.versions.findByAssetId(ASSET, paginationQuerySchema.parse({ limit: "3", cursor }));
      listed.push(...page.items.map((v) => v.version));
      cursor = page.cursor;
    } while (cursor);
    expect(listed).toEqual([7, 6, 5, 4, 3, 2, 1]);
    for (const [i, id] of ids.entries()) expect(await served(id, "n.txt")).toBe(`body ${i}`);
  });

  test("a multipart upload completes, and two completions at once still agree", async () => {
    const res = await start({ filename: "big.bin", size: 8, partCount: 2, contentEncoding: "identity" });
    const { uploadId, parts } = await res.json() as { uploadId: string; parts: unknown[] };
    expect(parts).toHaveLength(2);
    [...multipart.values()][0].parts.push(text("half"), text("half"));
    const etags = [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }];
    const done = await Promise.all([finish(uploadId, etags), finish(uploadId, etags)]);
    expect(done.map((r) => r.status)).toEqual([201, 201]);
    expect(await served(uploadId, "big.bin")).toBe("halfhalf");
  });

  test("a completion before the bytes arrive is 404 and can be repeated", async () => {
    const res = await start({ filename: "late.txt", size: 4, contentEncoding: "identity", sha256: sha256("late") });
    const { uploadId } = await res.json() as { uploadId: string };
    const early = await finish(uploadId);
    const missing = await finish("cccccccccccccccc");
    expect(early.status).toBe(404);
    expect(Object.fromEntries(early.headers)).toEqual(Object.fromEntries(missing.headers));
    expect(await early.text()).toBe(await missing.text());
    await put(`assets/${ASSET}/v/${uploadId}/late.txt`, text("late"));
    expect((await finish(uploadId)).status).toBe(201);
  });

  test("a failed write keeps the object and the session, so completing again succeeds", async () => {
    const id = await upload("second.txt", text("second"));
    vi.spyOn(deps.writes, "createVersion").mockRejectedValueOnce(new Error("D1 timeout"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await finish(id)).status).toBe(500);
    expect((await finish(id)).status).toBe(201);
  });
});

describe("who may upload a version", () => {
  test("a finished session answers only a caller who could have completed it", async () => {
    const id = await upload("second.txt", text("second"));
    await finish(id);
    const refused = await Promise.all([
      finish(id, undefined, { "X-Session-Id": "fedcba9876543210" }), finish(id, undefined, {}), finish("cccccccccccccccc"),
    ]);
    expect(refused.map((r) => r.status)).toEqual([404, 404, 404]);
    const bodies = await Promise.all(refused.map((r) => r.json()));
    expect(bodies[0]).toEqual(bodies[2]);
    deps.anonymousUploadEnabled = false;
    expect((await finish(id)).status).toBe(404);
    deps.anonymousUploadEnabled = true;
    expect((await finish(id)).status).toBe(201);
    await removeVersion(id);
    expect((await finish(id)).status).toBe(404);
  });

  test("another anonymous session can neither start nor complete one", async () => {
    const other = { "X-Session-Id": "fedcba9876543210" };
    expect((await start({ filename: "x.txt", size: 1 }, other)).status).toBe(404);
    const id = await upload("second.txt", text("second"));
    expect((await finish(id, undefined, other)).status).toBe(404);
    expect((await finish(id, undefined, {})).status).toBe(404);
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect((await finish(id)).status).toBe(201);
  });

  test("an asset that does not exist is 404", async () => {
    expect((await start({ filename: "x.txt", size: 1 }, anonymous, "bbbbbbbbbbbbbbbb")).status).toBe(404);
  });

  test("anonymous uploads switched off stop both steps", async () => {
    const id = await upload("second.txt", text("second"));
    const closed = (await fixture({ ...deps, anonymousUploadEnabled: false })).app;
    const complete = await closed.request(`/api/v1/assets/uploads/${id}/complete`, { method: "POST", headers: anonymous });
    const unknown = await closed.request(`/api/v1/assets/uploads/${"b".repeat(16)}/complete`, { method: "POST", headers: anonymous });
    expect([complete.status, await complete.text()]).toEqual([404, await unknown.text()]);
    expect((await closed.request(`/api/v1/assets/${ASSET}/uploads`, {
      method: "POST", headers: { "Content-Type": "application/json", ...anonymous }, body: JSON.stringify({ filename: "x", size: 1 }),
    })).status).toBe(401);
    expect(await deps.versions.count(ASSET)).toBe(0);
  });

  test("a member who may no longer upload cannot complete what they started", async () => {
    const PROJECT_ASSET = "cccccccccccccccc";
    await seedAsset({ id: PROJECT_ASSET, sessionId: undefined, projectId: "p1" });
    const member = await bearer("u1");
    const begun = await start({ filename: "p.txt", size: 4, contentEncoding: "identity", sha256: sha256("body") }, member, PROJECT_ASSET);
    expect(begun.status).toBe(201);
    const { uploadId } = await begun.json() as { uploadId: string };
    await put(`assets/${PROJECT_ASSET}/v/${uploadId}/p.txt`, text("body"));

    for (const now of ["viewer", null] as const) {
      role = now;
      expect((await finish(uploadId, undefined, member)).status).toBe(404);
      expect((await start({ filename: "p.txt", size: 4 }, member, PROJECT_ASSET)).status).toBe(404);
    }
    role = "editor";
    expect((await finish(uploadId, undefined, await bearer("someone-else"))).status).toBe(404);
    expect((await finish(uploadId, undefined, anonymous)).status).toBe(404);
    expect(await deps.versions.count(PROJECT_ASSET)).toBe(0);
    expect((await finish(uploadId, undefined, member)).status).toBe(201);
    expect(await deps.storageUsage.get("project:p1")).toMatchObject({ totalSize: 4 });
    expect(await deps.storageUsage.get("workspace:w1")).toMatchObject({ totalSize: 4 });

    // Completed: the answer can be had again, by a caller who may upload, without the internal blob key.
    await sql.execute("UPDATE asset_versions SET blob_key = 'blobs/p1/x' WHERE id = ?1", [uploadId]);
    const again = await finish(uploadId, undefined, member);
    expect(again.status).toBe(201);
    expect((await again.json() as { version: object }).version).not.toHaveProperty("blobKey");
    for (const now of ["viewer", null] as const) {
      role = now;
      expect((await finish(uploadId, undefined, member)).status).toBe(404);
    }
  });
});

describe("an asset deleted during the upload", () => {
  test("leaves no version, no usage and no object, and ends the session", async () => {
    const id = await upload("second.txt", text("second"));
    await deps.writes.deleteAsset({ asset: (await deps.metadata.find(ASSET))!, usageScopes: ["anonymous"] });
    expect((await finish(id)).status).toBe(404);
    expect(await swept(keyOf(id, "second.txt"))).toBe(true);
    expect(await deps.uploadSessions.find(id)).toBeNull();
    expect(await deps.storageUsage.get("anonymous")).toMatchObject({ totalSize: 0, assetCount: 0 });
  });

  test("the same when the delete lands between the check and the write", async () => {
    const id = await upload("second.txt", text("second"));
    const write = deps.writes.createVersion.bind(deps.writes);
    vi.spyOn(deps.writes, "createVersion").mockImplementationOnce(async (input) => {
      await deps.writes.deleteAsset({ asset: (await deps.metadata.find(ASSET))!, usageScopes: ["anonymous"] });
      return write(input);
    });
    expect((await finish(id)).status).toBe(404);
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect(await swept(keyOf(id, "second.txt"))).toBe(true);
    expect((await deps.storageUsage.get("anonymous"))?.totalSize).toBe(0);
  });
});

describe("the declared hash", () => {
  test("confirmed by the store, the version is verified", async () => {
    const id = await upload("d.bin", DATA, { sha256: sha256(DATA) });
    storeReports(sha256(DATA));
    expect(await (await finish(id)).json()).toMatchObject({ version: { sha256: sha256(DATA), integrity: "verified" } });
    expect(queue.size).toBe(0);
  });

  test("contradicted by the store, nothing is kept", async () => {
    const id = await upload("d.bin", DATA, { sha256: "0".repeat(64) });
    storeReports(sha256(DATA));
    const res = await finish(id);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "checksum_mismatch" });
    expect(await (await finish(id)).json()).toMatchObject({ code: "checksum_mismatch" });
    expect(await swept(keyOf(id, "d.bin"))).toBe(true);
    expect(await deps.versions.count(ASSET)).toBe(0);
  });

  test("unconfirmed, the version is pending until its own job settles it", async () => {
    const id = await upload("d.bin", DATA, { sha256: sha256(DATA) });
    storeReports(undefined);
    expect(await (await finish(id)).json()).toMatchObject({ version: { integrity: "pending" } });
    const cached = async () => (await app.request(`/files/${id}/d.bin`, { headers: anonymous })).headers.get("Cache-Control");
    // A mismatch would delete these bytes, so no cache may keep them for good.
    expect(await cached()).not.toContain("immutable");
    await put(`assets/${ASSET}/v/${id}/_thumbs/${thumbnailFilename("sm")}`, text("thumb"));
    const thumb = async () => (await app.request(`/files/${id}/d.bin?thumb=sm`, { headers: anonymous })).headers.get("Cache-Control");
    expect(await thumb()).toContain("must-revalidate");
    withHash(sha256(DATA));
    await drain();
    expect(await deps.versions.find(id)).toMatchObject({ integrity: "verified", sha256: sha256(DATA) });
    expect(await cached()).toContain("immutable");
    expect(await thumb()).toContain("immutable");
    expect((await deps.metadata.find(ASSET))?.integrity).toBeUndefined();
  });

  test("found wrong later, only that version goes, with its bytes and its usage", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const good = await upload("good.txt", text("good"));
    await finish(good);
    const bad = await upload("d.zip", DATA, { sha256: "0".repeat(64) });
    storeReports(undefined);
    const { version } = await (await finish(bad)).json() as { version: { jobId: string } };
    await deps.metadata.update(ASSET, { activeVersionId: bad });
    withHash(sha256(DATA));
    await drain();
    expect(await deps.versions.find(bad)).toBeNull();
    expect(await storage.head(`assets/${ASSET}/v/${bad}/d.zip`)).toBeNull();
    expect(await deps.versions.find(good)).not.toBeNull();
    expect((await deps.metadata.find(ASSET))?.activeVersionId ?? null).toBeNull();
    expect((await deps.storageUsage.get("anonymous"))?.totalSize).toBe(9);
    expect((await deps.jobs.find(version.jobId))?.status).toBe("failed");
  });

  test("a first upload still being verified takes no version, before or after the bytes", async () => {
    const id = await upload("second.txt", text("second"));
    await sql.execute("UPDATE assets SET integrity = 'pending', sha256 = ?1 WHERE id = ?2", ["1".repeat(64), ASSET]);
    const refused = await start({ filename: "x.txt", size: 1 });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "upload_under_verification" });
    expect((await finish(id)).status).toBe(409);
    await sql.execute("UPDATE assets SET integrity = 'verified' WHERE id = ?1", [ASSET]);
    expect((await finish(id)).status).toBe(201);
  });
});

describe("what a first upload's session also checks", () => {
  test("content labelled gzip that is not gzip is refused, and nothing is kept", async () => {
    const id = await upload("d.json", text("{\"plain\": true}"), { contentEncoding: "gzip" });
    const head = storage.head.bind(storage);
    vi.spyOn(storage, "head").mockImplementation(async (key) => {
      const found = await head(key);
      return found && { ...found, contentEncoding: "gzip" };
    });
    await expectProblem(await finish(id), 400, "not_gzip");
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect(await swept(keyOf(id, "d.json"))).toBe(true);
  });

  /** A single PUT that stores `stored` bytes in a session for `size`. */
  async function store(size: number, stored: number, contentEncoding = "identity"): Promise<string> {
    const data = gzipSync("x").subarray(0, stored);
    const body = Buffer.concat([data, Buffer.alloc(stored - data.length)]);
    const res = await start({ filename: "d.bin", size, contentEncoding, sha256: sha256(body) });
    const { uploadId } = await res.json() as { uploadId: string };
    await storage.put(keyOf(uploadId, "d.bin"), new Blob([body]).stream(), "text/plain", stored, contentEncoding === "gzip" ? { contentEncoding } : undefined);
    return uploadId;
  }
  const tooLarge = withDetail("The uploaded file is larger than its declared size; nothing was stored");

  test.each([true, false])("more bytes than declared are refused each time, and nothing is kept (blob storage %s)", async (enabled) => {
    deps.blobStorageEnabled = enabled;
    const id = await store(10, 11);
    const refuse = async () => {
      const res = await finish(id);
      expect(await expectProblem(res, 422, "declared_size_exceeded")).toEqual(tooLarge);
    };
    await refuse();
    await refuse();
    await put(keyOf(id, "d.bin"), text("0123456789"));
    await refuse();
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect(await usage()).toBe(5);
    expect(await swept(keyOf(id, "d.bin"))).toBe(true);
    await refuse();
  });

  test("a multipart upload larger than declared is refused each time too", async () => {
    const { uploadId } = await (await start({ filename: "d.bin", size: 8, partCount: 2, contentEncoding: "identity" })).json() as { uploadId: string };
    [...multipart.values()][0].parts.push(text("12345"), text("6789"));
    const parts = [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }];
    for (let i = 0; i < 2; i++) expect((await finish(uploadId, parts)).status).toBe(422);
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect(await swept(keyOf(uploadId, "d.bin"))).toBe(true);
  });

  test("a refused session read as it was before the refusal still adds no version", async () => {
    const { uploadId: id } = await (await start({ filename: "d.bin", size: 10, contentEncoding: "identity", sha256: sha256("0123456789") })).json() as { uploadId: string };
    await put(keyOf(id, "d.bin"), text("01234567890"));
    const before = (await deps.uploadSessions.find(id))!;
    expect((await finish(id)).status).toBe(422);
    await deps.uploadSessions.save(before, 3600);
    await put(keyOf(id, "d.bin"), text("0123456789"));
    expect((await finish(id)).status).toBe(404);
    expect(await deps.versions.count(ASSET)).toBe(0);
  });

  test("a refusal answers with the version of a completion that was faster, and keeps its file", async () => {
    const id = await store(10, 10);
    const head = storage.head.bind(storage);
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      expect((await finish(id)).status).toBe(201);
      return { ...(await head(key))!, size: 11 };
    });
    const res = await finish(id);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ version: { id, size: 10 } });
    expect(await deps.versions.count(ASSET)).toBe(1);
    expect(await usage()).toBe(15);
    expect(await deps.uploadSessions.find(id)).toBeNull();
    expect(await swept(keyOf(id, "d.bin"))).toBe(false);
  });

  test.each([true, false])("a format that a setting turns on is an archive only then (%s)", async (moreFormats) => {
    deps.archiveSettings = { ...deps.archiveSettings, moreFormats };
    const { version } = await (await finish(await upload("d.7z", DATA))).json() as { version: object };
    if (moreFormats) expect(version).toMatchObject({ type: "archive", archiveFormat: "7z", status: "pending" });
    else expect(version).not.toHaveProperty("archiveFormat");
    const queued = queue.receive().filter((m) => "archiveFormat" in (m.body as object));
    expect(queued).toHaveLength(moreFormats ? 1 : 0);
  });

  test("gzip data may be a little larger than the size before compression, and no more", async () => {
    expect((await finish(await store(10, 10 + 2 + 1024, "gzip"))).status).toBe(201);
    expect((await finish(await store(10, 10 + 2 + 1025, "gzip"))).status).toBe(422);
  });

  test("parts that are not parts are refused, and the session can still be completed", async () => {
    const id = await upload("second.txt", text("second"));
    for (const parts of [[{ partNumber: 1 }], [{ partNumber: 0, etag: "a" }], "x"]) {
      expect((await finish(id, parts as unknown[])).status).toBe(400);
    }
    expect((await finish(id)).status).toBe(201);
  });

  test("a multipart upload is not assembled once its URLs have expired", async () => {
    const { uploadId } = await (await start({ filename: "big.bin", size: 8, partCount: 2, contentEncoding: "identity" })).json() as { uploadId: string };
    [...multipart.values()][0].parts.push(text("half"), text("half"));
    const session = (await deps.uploadSessions.find(uploadId))!;
    await deps.uploadSessions.save({ ...session, expiresAt: Date.now() - 1 }, 60);
    expect((await finish(uploadId, [{ partNumber: 1, etag: "a" }])).status).toBe(404);
    expect(await storage.head(keyOf(uploadId, "big.bin"))).toBeNull();
    expect(multipart.size).toBe(1);
  });

  test("an upload the sweep has given up on adds no version", async () => {
    const id = await upload("second.txt", text("second"));
    expect(await swept(keyOf(id, "second.txt"))).toBe(true);
    await put(keyOf(id, "second.txt"), text("second"));
    const { expiresAt } = (await deps.uploadSessions.find(id))!;
    expect((await finish(id)).status).toBe(404);
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect((await deps.blobRefs.find(keyOf(id, "second.txt")))?.zeroSince).toBe(expiresAt);
    expect(await swept(keyOf(id, "second.txt"))).toBe(true);
  });

  test("with blob storage off a hash the store did not confirm is not recorded", async () => {
    deps.blobStorageEnabled = false;
    const id = await upload("d.bin", DATA);
    storeReports(undefined);
    const { version } = await (await finish(id)).json() as { version: object };
    expect(version).not.toHaveProperty("integrity");
    expect(version).not.toHaveProperty("sha256");
    expect(queue.size).toBe(0);
  });
});

test("the second copy of the same bytes is shared: its own object goes, both versions stay readable until the last is deleted", async () => {
  await deps.sessions.save({ id: SESSION, createdAt: 1 } as never, 3600);
  const blob = await app.request(`/api/v1/assets/${ASSET}`, {
    method: "POST", body: DATA as BodyInit,
    headers: { ...anonymous, "X-Filename": "a.bin", "Content-Length": String(DATA.byteLength), "X-Content-SHA256": sha256(DATA) },
  });
  expect(blob.status).toBe(201);
  const { version: { id: direct } } = await blob.json() as { version: { id: string } };
  const id = await upload("b.bin", DATA);
  expect((await finish(id)).status).toBe(201);
  const [a, b] = [await deps.versions.find(direct), await deps.versions.find(id)];
  expect(b?.blobKey).toBe(a?.blobKey);
  expect(b?.blobKey).toMatch(/^blobs\//);
  expect(await swept(keyOf(id, "b.bin"))).toBe(true);
  expect(await served(id, "b.bin")).toBe("declared bytes");
  expect((await removeVersion(direct)).status).toBe(204);
  expect(await swept(keyOf(id, "b.bin"))).toBe(true);
  expect(await served(id, "b.bin")).toBe("declared bytes");
  await removeVersion(id);
  expect(await swept(b!.blobKey!)).toBe(true);
});

test.each([
  ["on", true, /^blobs\//],
  ["off", false, undefined],
] as const)("with blob storage %s, a completion that is given a blob scope", async (_, blobStorage, key) => {
  await deps.sessions.save({ id: SESSION, createdAt: 1 } as never, 3600);
  expect((await app.request(`/api/v1/assets/${ASSET}`, {
    method: "POST", body: DATA as BodyInit,
    headers: { ...anonymous, "X-Filename": "a.bin", "Content-Length": String(DATA.byteLength), "X-Content-SHA256": sha256(DATA) },
  })).status).toBe(201);
  const id = await upload("b.bin", DATA);
  const session = (await deps.uploadSessions.find(id))!;
  if (!isVersionUploadSession(session)) throw new Error("not a version's session");
  const done = await completeVersionUpload(
    { ...deps, sessions: deps.uploadSessions, baseUrl: "https://x", blobStorage }, session, (await deps.metadata.find(ASSET))!,
    { usageScopes: ["anonymous"], blobScope: await blobScopeFor(deps.projects, null, SESSION) },
  );
  expect(done?.version.integrity).toBe("verified");
  if (key) expect((await deps.versions.find(id))?.blobKey).toMatch(key);
  else expect((await deps.versions.find(id))?.blobKey).toBeUndefined();
});

test("a version that shares a blob keeps the entity tag its own upload got", async () => {
  await deps.sessions.save({ id: SESSION, createdAt: 1 } as never, 3600);
  const direct = await app.request(`/api/v1/assets/${ASSET}`, {
    method: "POST", body: DATA as BodyInit,
    headers: { ...anonymous, "X-Filename": "a.bin", "Content-Length": String(DATA.byteLength), "X-Content-SHA256": sha256(DATA) },
  });
  const { version } = await direct.json() as { version: { id: string } };
  // As a store tags an object that was written in parts.
  storage.setMultipartEtag((await deps.versions.find(version.id))!.blobKey!, 2);
  const id = await upload("b.bin", DATA);
  const own = (await storage.head(keyOf(id, "b.bin")))!.etag;
  const done = await finish(id);
  expect(JSON.stringify(await done.json())).not.toContain("storeEtag");
  expect((await deps.versions.find(id))?.blobKey).toMatch(/^blobs\//);
  expect((await app.request(`/files/${id}/b.bin`, { headers: anonymous })).headers.get("ETag")).toBe(own);
});

describe("events", () => {
  const PROJECT_ASSET = "cccccccccccccccc";
  const PRIVATE = "yamada-taro";
  let member: Record<string, string>;
  beforeEach(async () => {
    await seedAsset({ id: PROJECT_ASSET, sessionId: undefined, projectId: "p1" });
    member = await bearer("u1");
    await sql.execute("DELETE FROM events");
  });
  const recorded = async () => (await sql.execute("SELECT * FROM events ORDER BY seq")).rows;
  async function begin(hash = sha256("body")) {
    const res = await start({ filename: `${PRIVATE}.txt`, contentType: `text/plain; name=${PRIVATE}`, size: 4, contentEncoding: "identity", sha256: hash }, member, PROJECT_ASSET);
    const { uploadId } = await res.json() as { uploadId: string };
    await put(`assets/${PROJECT_ASSET}/v/${uploadId}/${PRIVATE}.txt`, text("body"));
    return uploadId;
  }

  test("a completed upload leaves one, by its caller, however often it is completed", async () => {
    const id = await begin();
    expect(await recorded()).toEqual([]);
    await Promise.all([finish(id, undefined, member), finish(id, undefined, member)]);
    await finish(id, undefined, member);
    const rows = await recorded();
    expect(rows.map((e) => [e.type, e.project_id, e.asset_id, JSON.parse(e.data as string)])).toEqual([
      ["asset.version.created", "p1", PROJECT_ASSET,
        { assetId: PROJECT_ASSET, versionId: id, version: 1, size: 4, contentType: "text/plain", status: null }],
    ]);
    expect(rows[0]).toMatchObject({ actor_type: "user", actor_id: expect.stringMatching(/^act_/) });
    expect(JSON.stringify(rows)).not.toContain(PRIVATE);
  });

  test("a refused, failed or abandoned one leaves none", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const wrong = await begin("0".repeat(64));
    expect((await finish(wrong, undefined, member)).status).toBe(422);
    const id = await begin();
    expect((await finish(id, undefined, anonymous)).status).toBe(404);
    vi.spyOn(deps, "recordAs").mockReturnValue(deps);
    const write = pauseWrite();
    const slow = finish(id, undefined, member);
    await write.reached;
    await deps.writes.deleteAsset({ asset: (await deps.metadata.find(PROJECT_ASSET))! });
    write.release();
    expect((await slow).status).toBe(404);
    expect((await recorded()).map((e) => e.type)).toEqual(["asset.deleted"]);
  });

  test("a version its verification rejects leaves its deletion too", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    storeReports(undefined);
    const id = await begin("0".repeat(64));
    await finish(id, undefined, member);
    withHash(sha256("body"));
    await drain();
    expect((await recorded()).map((e) => e.type)).toEqual(["asset.version.created", "asset.version.deleted"]);
  });
});

describe("archives", () => {
  test("an archive gets an extraction job that names the version", async () => {
    const zip = writeZip([{ name: "index.html", data: text("<p>v1") }]);
    const id = await upload("site.zip", zip);
    const body = await (await finish(id)).json() as { version: { jobId: string }; siteUrl: string };
    expect(body).toMatchObject({ version: { type: "archive", status: "pending", archiveFormat: "zip" }, siteUrl: `https://${ASSET}.site.test/` });
    expect(await deps.jobs.find(body.version.jobId)).toMatchObject({ assetId: ASSET, versionId: id, status: "pending" });
    const messages = queue.bodies.map((m) => m as { archiveKey?: string; versionId?: string });
    expect(messages.find((m) => m.archiveKey)).toMatchObject({ versionId: id, archiveKey: `assets/${ASSET}/v/${id}/site.zip` });
    expect(await served(id, "index.html")).toBe("<p>v1");
  });

  test("skipExtraction stores the archive without a job", async () => {
    const id = await upload("site.zip", writeZip([{ name: "a.txt", data: text("a") }]), { skipExtraction: true });
    const { version } = await (await finish(id)).json() as { version: Record<string, unknown> };
    expect(version).toMatchObject({ type: "archive", archiveFormat: "zip" });
    expect(version.status).toBeUndefined();
    expect(version.jobId).toBeUndefined();
  });
});

describe("a session adds its version once", () => {
  test("a completion still in flight does not bring back a version deleted meanwhile", async () => {
    const id = await upload("second.txt", text("second"));
    const write = pauseWrite();
    const slow = finish(id);
    await write.reached;
    expect((await finish(id)).status).toBe(201);
    expect((await removeVersion(id)).status).toBe(204);
    write.release();
    expect((await slow).status).toBe(404);
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect(await usage()).toBe(5);
    expect(await served(ASSET, "first.txt")).toBe("first");
  });

  test("nor does a repeated multipart completion that still sees the session: it is a 404", async () => {
    const res = await start({ filename: "big.bin", size: 8, partCount: 2, contentEncoding: "identity" });
    const { uploadId } = await res.json() as { uploadId: string };
    [...multipart.values()][0].parts.push(text("half"), text("half"));
    const etags = [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }];
    const session = (await deps.uploadSessions.find(uploadId))!;
    expect((await finish(uploadId, etags)).status).toBe(201);
    expect((await removeVersion(uploadId)).status).toBe(204);
    await swept(keyOf(uploadId, "big.bin"));
    await deps.uploadSessions.save(session, 3600);
    expect((await finish(uploadId, etags)).status).toBe(404);
    expect(await deps.uploadSessions.find(uploadId)).toBeNull();
    expect(await deps.versions.count(ASSET)).toBe(0);
  });

  test("a store that fails to assemble a multipart upload leaves it to be completed again", async () => {
    const res = await start({ filename: "big.bin", size: 8, partCount: 2, contentEncoding: "identity" });
    const { uploadId } = await res.json() as { uploadId: string };
    [...multipart.values()][0].parts.push(text("half"), text("half"));
    const etags = [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }];
    vi.spyOn(presigned, "completeMultipartUpload").mockRejectedValueOnce(new Error("503 SlowDown"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await finish(uploadId, etags)).status).toBe(500);
    expect((await finish(uploadId, etags)).status).toBe(201);
    expect(await served(uploadId, "big.bin")).toBe("halfhalf");
  });

  test("a completion that fails while another one commits answers with the version that one wrote", async () => {
    const id = await upload("second.txt", text("second"));
    const { blobRefs, versions } = deps;
    vi.spyOn(deps, "recordAs").mockReturnValue(deps);
    vi.spyOn(deps.writes, "createVersion").mockRejectedValueOnce(new Error("D1 timeout"));
    // The other completion lands between the loser's two reads after its failure, whichever comes first.
    let armed = true;
    const winBetween = async <T>(read: Promise<T>): Promise<T> => {
      const value = await read;
      if (armed) { armed = false; expect((await finish(id)).status).toBe(201); }
      return value;
    };
    const find = versions.find.bind(versions);
    const ledger = blobRefs.find.bind(blobRefs);
    let reads = 0;
    vi.spyOn(blobRefs, "find").mockImplementation((key) => winBetween(ledger(key)));
    vi.spyOn(versions, "find").mockImplementation((vid) => (vid === id && ++reads === 2 ? winBetween(find(vid)) : find(vid)));
    expect((await finish(id)).status).toBe(201);
    expect(armed).toBe(false);
    expect(await deps.versions.count(ASSET)).toBe(1);
  });

  test("nor one that verification rejected", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = await upload("d.bin", DATA, { sha256: "0".repeat(64) });
    storeReports(undefined);
    const write = pauseWrite();
    const slow = finish(id);
    await write.reached;
    expect((await finish(id)).status).toBe(201);
    withHash(sha256(DATA));
    await drain();
    write.release();
    expect((await slow).status).toBe(404);
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect(await usage()).toBe(5);
  });

  test("bytes sent again to the URL of a deleted version are dropped, and so is the session", async () => {
    const id = await upload("second.txt", text("second"));
    const session = await deps.uploadSessions.find(id);
    await finish(id);
    await removeVersion(id);
    await deps.uploadSessions.save(session!, 60);
    await put(keyOf(id, "second.txt"), text("second"));
    expect((await finish(id)).status).toBe(404);
    expect(await deps.versions.count(ASSET)).toBe(0);
    expect(await swept(keyOf(id, "second.txt"))).toBe(true);
    expect(await deps.uploadSessions.find(id)).toBeNull();
  });

  test("so are bytes sent again after the version went with its asset", async () => {
    const id = await upload("second.txt", text("second"));
    const key = keyOf(id, "second.txt");
    await finish(id);
    expect((await app.request(`/api/v1/assets/${ASSET}`, { method: "DELETE", headers: anonymous })).status).toBeLessThan(300);
    expect(await storage.head(key)).toBeNull();
    await put(key, text("second"));
    expect(await swept(key)).toBe(true);
  });

  test.each(["/api/v1/assets/uploads", `/api/v1/assets/${ASSET}/uploads`])("a single PUT needs a declared hash, a multipart upload does not: %s", async (path) => {
    await deps.sessions.save({ id: SESSION, createdAt: 1 } as never, 3600);
    const begin = (body: Record<string, unknown>) => app.request(path, {
      method: "POST", headers: { ...anonymous, "Content-Type": "application/json" }, body: JSON.stringify({ filename: "x.txt", ...body }),
    });
    for (const body of [{ size: 1 }, { size: 1, partCount: 1 }]) {
      const refused = await begin(body);
      const problem = await expectProblem(refused, 400, "invalid_request", "sha256");
      expect(problem).toMatchObject({ errors: [{ code: "invalid_type", detail: expect.stringContaining("sha256 is required") }] });
    }
    const signed = vi.spyOn(presigned, "generatePutUrl");
    expect((await begin({ size: 1, sha256: "0".repeat(64) })).status).toBe(201);
    expect(signed.mock.calls[0][3]).toEqual({ sha256: "0".repeat(64), createOnly: true });
    expect((await begin({ size: 8, partCount: 2 })).status).toBe(201);
  });

  test.each(["/api/v1/assets/uploads", `/api/v1/assets/${ASSET}/uploads`])("a client can fall back to direct upload on %s", async (path) => {
    deps.presignedUrls = null;
    await deps.sessions.save({ id: SESSION, createdAt: 1 } as never, 3600);
    const res = await app.request(path, {
      method: "POST", headers: { ...anonymous, "Content-Type": "application/json" }, body: JSON.stringify({ filename: "x.txt", size: 1 }),
    });
    await expectProblem(res, 501, "presigned_uploads_unavailable");
  });

  test("a size that is not a whole number of bytes is refused", async () => {
    for (const size of [-5, 1.5]) expect((await start({ filename: "x.txt", size, sha256: sha256("x") })).status).toBe(400);
  });
});

describe("what goes wrong on the way out", () => {
  test("an asset deleted while the store assembles a multipart upload leaves no object, though the abort is refused", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { uploadId } = await (await start({ filename: "big.bin", size: 8, partCount: 2, contentEncoding: "identity" })).json() as { uploadId: string };
    [...multipart.values()][0].parts.push(text("half"), text("half"));
    vi.spyOn(presigned, "abortMultipartUpload").mockRejectedValue(new Error("NoSuchUpload"));
    const assemble = presigned.completeMultipartUpload;
    vi.spyOn(presigned, "completeMultipartUpload").mockImplementationOnce(async (...args) => {
      expect((await app.request(`/api/v1/assets/${ASSET}`, { method: "DELETE", headers: anonymous })).ok).toBe(true);
      return assemble(...args);
    });
    expect((await finish(uploadId, [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }])).status).toBe(404);
    expect(await storage.head(keyOf(uploadId, "big.bin"))).toBeNull();
    expect(await deps.uploadSessions.find(uploadId)).toBeNull();
  });

  test("a stranger's malformed body is answered like a session that does not exist", async () => {
    const id = await upload("second.txt", text("second"));
    const malformed = (uploadId: string, headers: Record<string, string>) => app.request(`/api/v1/assets/uploads/${uploadId}/complete`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{",
    });
    const other = { "X-Session-Id": "fedcba9876543210" };
    const [real, none] = [await malformed(id, other), await malformed("bbbbbbbbbbbbbbbb", other)];
    expect([real.status, await real.text()]).toEqual([none.status, await none.text()]);
    expect((await malformed(id, anonymous)).status).toBe(400);
    expect((await finish(id)).status).toBe(201);
  });
});
