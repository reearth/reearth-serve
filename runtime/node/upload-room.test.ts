// How long an open presigned upload holds room under a quota (ADR-004), through
// the real routes, the cleanup and the SQLite stores.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { endExpiredUploads } from "../../core/asset/usecase/end-upload";
import type { UploadPart } from "../../core/asset/model";
import { writeZip } from "../../adapters/memory/zip";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const ISSUER = "https://issuer.example.test/";
const JSON_TYPE = { "Content-Type": "application/json" };

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let owner: Record<string, string>;
/** The multipart uploads that the store still has open, by the key they write. */
let inStore: Map<string, string>;
let lifetimes: number[];

const zeros = (size: number) => createHash("sha256").update(new Uint8Array(size)).digest("hex");
const body = (size: number) => new Blob([new Uint8Array(size)]).stream();

async function start(quotas: Record<string, string>) {
  runtime = buildNodeRuntime({ BASE_URL: "https://localhost", SIGNING_SECRET: "x".repeat(32), ANONYMOUS_UPLOAD_ENABLED: "true", ...quotas });
  inStore = new Map();
  lifetimes = [];
  runtime.deps.presignedUrls = {
    generatePutUrl: async (_key, _type, seconds) => { lifetimes.push(seconds); return { url: "http://storage.invalid/put", headers: {} }; },
    createMultipartUpload: async (key) => { inStore.set(key, "mpu"); return "mpu"; },
    generateUploadPartUrl: async (_key, _id, _part, seconds) => { lifetimes.push(seconds); return "http://storage.invalid/part"; },
    completeMultipartUpload: async (key, _id, parts: UploadPart[]) => {
      if (!inStore.delete(key)) throw new Error("NoSuchUpload");
      await runtime.deps.storage.put(key, body(parts.length), "application/octet-stream", parts.length);
    },
    abortMultipartUpload: async (key) => { inStore.delete(key); },
  };
  runtime.deps.auth = { issuer: ISSUER, jwks: (async () => SECRET) as unknown as JWTVerifyGetKey };
  app = createApp(runtime.deps);
  owner = await signedIn("u1");
}

const signedIn = async (user: string): Promise<Record<string, string>> =>
  ({ Authorization: `Bearer ${await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject(user).setExpirationTime("100h").sign(SECRET)}` });

async function call(method: string, path: string, payload?: BodyInit, headers: Record<string, string> = owner) {
  const res = await app.fetch(new Request(`http://localhost/api/v1${path}`, { method, body: payload, headers }));
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const direct = (size: number, project: string | null) => call("POST", "/assets", new Uint8Array(size), {
  ...(project && { ...owner, "X-Project-Id": project }), "Content-Type": "application/octet-stream", "Content-Length": String(size), "X-Filename": "f.bin",
});
const open = (file: object, project: string | null = "a") =>
  call("POST", "/assets/uploads", JSON.stringify(file), { ...JSON_TYPE, ...(project && { ...owner, "X-Project-Id": project }) });
const complete = (id: string, parts?: UploadPart[]) =>
  call("POST", `/assets/uploads/${id}/complete`, parts && JSON.stringify({ parts }), { ...owner, ...(parts && JSON_TYPE) });
const single = (size: number) => ({ filename: "p.bin", size, sha256: zeros(size) });
const inParts = (size: number) => ({ filename: "p.bin", size, partCount: 2 });
const arrive = (key: string, size: number) => runtime.deps.storage.put(key, body(size), "application/octet-stream", size);
const stored = async () => (await runtime.deps.storage.list("")).keys;
const cleanAt = async (time: number) => {
  vi.setSystemTime(time);
  await handleScheduled(runtime.deps);
};

/** Two projects that share a workspace of 100 bytes. An upload into `b` finds what one into `a` leaves. */
async function startWorkspace() {
  await start({ STORAGE_QUOTA_WORKSPACE_BYTES: "100" });
  const { workspace } = (await call("POST", "/workspaces", JSON.stringify({ name: "W" }), { ...owner, ...JSON_TYPE })).body;
  for (const id of ["a", "b"]) await runtime.deps.projects.save({ id, name: id, createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: workspace.id });
}
/** `size` bytes fit, and not one more. */
async function expectRoom(size: number) {
  expect((await direct(size + 1, "b")).status).toBe(413);
  if (size === 0) return;
  const { status, body: { asset } } = await direct(size, "b");
  expect(status).toBe(201);
  await call("DELETE", `/assets/${asset.id}`);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("an upload that nobody finishes", () => {
  beforeEach(startWorkspace);

  test.each([["in one part", single(80)], ["in parts", inParts(80)]])("%s holds its room until an hour after its link", async (_, file) => {
    const began = Date.now();
    await open(file);
    await cleanAt(began + 2 * HOUR - MINUTE);
    await expectRoom(20);
    await cleanAt(began + 2 * HOUR + MINUTE);
    await expectRoom(100);
    expect(inStore.size).toBe(0);
  });

  test("leaves no bytes behind, and none that arrive late stay", async () => {
    const began = Date.now();
    const { uploadId } = (await open(single(80))).body;
    const key = `assets/${uploadId}/p.bin`;
    await arrive(key, 80);
    await cleanAt(began + 2 * HOUR + MINUTE);
    expect(await stored()).toEqual([]);
    expect((await complete(uploadId)).status).toBe(404);
    await arrive(key, 80);
    await cleanAt(began + 27 * HOUR);
    expect(await stored()).toEqual([]);
  });

  test("can still be completed until its room is given back", async () => {
    const began = Date.now();
    const { uploadId } = (await open(single(80))).body;
    await arrive(`assets/${uploadId}/p.bin`, 80);
    await cleanAt(began + 2 * HOUR - MINUTE);
    expect((await complete(uploadId)).status).toBe(201);
    await expectRoom(20);
    await cleanAt(began + 3 * HOUR);
    await expectRoom(20);
    expect(await stored()).toEqual([`assets/${uploadId}/p.bin`]);
  });

  test("is counted once when it is completed while the cleanup ends it", async () => {
    const began = Date.now();
    const { uploadId } = (await open(single(80))).body;
    const key = `assets/${uploadId}/p.bin`;
    await arrive(key, 80);
    vi.setSystemTime(began + 2 * HOUR + MINUTE);
    const { blobRefs } = runtime.deps;
    const list = blobRefs.listExpiredUploads.bind(blobRefs);
    vi.spyOn(blobRefs, "listExpiredUploads").mockImplementationOnce(async (...args) => {
      const due = await list(...args);
      expect(due).toMatchObject([{ key }]);
      expect((await complete(uploadId)).status).toBe(201);
      return due;
    });
    await handleScheduled(runtime.deps);
    expect(await stored()).toEqual([key]);
    await expectRoom(20);
    await call("DELETE", `/assets/${uploadId}`);
    await expectRoom(100);
  });

  test("is not completed when the cleanup ends it first", async () => {
    const began = Date.now();
    const { uploadId } = (await open(single(80))).body;
    await arrive(`assets/${uploadId}/p.bin`, 80);
    vi.setSystemTime(began + 2 * HOUR + MINUTE);
    const { storageUsage } = runtime.deps;
    const admit = storageUsage.admit.bind(storageUsage);
    // The last step before the asset is written.
    const cleaned = vi.spyOn(storageUsage, "admit").mockImplementationOnce(async (...args) => {
      await admit(...args);
      await handleScheduled(runtime.deps);
    });
    expect((await complete(uploadId)).status).toBe(404);
    expect(cleaned).toHaveBeenCalled();
    expect(await runtime.deps.metadata.find(uploadId)).toBeNull();
    await expectRoom(100);
    expect(await stored()).toEqual([]);
  });

  test("keeps its room while the store does not abort it, and is tried again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const began = Date.now();
    await open(inParts(80));
    const abort = vi.spyOn(runtime.deps.presignedUrls!, "abortMultipartUpload").mockRejectedValue(new Error("503"));
    for (const hours of [2, 6, 24]) {
      await cleanAt(began + hours * HOUR + MINUTE);
      await expectRoom(20);
    }
    expect(abort).toHaveBeenCalledTimes(3);
    abort.mockRestore();
    await cleanAt(began + 24 * HOUR + 10 * MINUTE);
    await expectRoom(100);
    expect(inStore.size).toBe(0);
  });

  test("does not wait for the many before it that the store does not abort", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const began = Date.now();
    await start({ STORAGE_QUOTA_PROJECT_BYTES: "1000" });
    for (const id of ["a", "b"]) await runtime.deps.projects.save({ id, name: id, createdAt: 1, updatedAt: 1, ownerId: "u1" });
    for (let i = 0; i < 50; i++) await open(inParts(1));
    vi.spyOn(runtime.deps.presignedUrls!, "abortMultipartUpload").mockRejectedValue(new Error("503"));
    vi.setSystemTime(began + MINUTE);
    await open(single(1000), "b");
    // Which ones a run takes is left to chance.
    for (let run = 0; run < 5; run++) await cleanAt(began + 2 * HOUR + (2 + run) * MINUTE);
    await expectRoom(1000);
  });

  test("does not keep the others from ending when the store does not delete it, and keeps its own room until then", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const began = Date.now();
    for (let i = 0; i < 2; i++) await arrive(`assets/${(await open(single(40))).body.uploadId}/p.bin`, 40);
    vi.spyOn(runtime.deps.storage, "delete").mockRejectedValueOnce(new Error("503"));
    await cleanAt(began + 2 * HOUR + MINUTE);
    await expectRoom(60);
    expect(await stored()).toHaveLength(1);
    await cleanAt(began + 2 * HOUR + 2 * MINUTE);
    await expectRoom(100);
    expect(await stored()).toEqual([]);
  });

  test("ends although deletes that never finish use up what a run may do", async () => {
    const began = Date.now();
    const { deps } = runtime;
    deps.limits = { subrequestBudget: 700 };
    await open(single(80));
    for (let i = 0; i < 100; i++) await deps.pendingCleanup.add(`assets/large${i}/`);
    const list = deps.storage.list.bind(deps.storage);
    vi.spyOn(deps.storage, "list").mockImplementation(async (at, options) =>
      at.startsWith("assets/large") ? { keys: [`${at}x`], cursor: "more" } : list(at, options));
    await cleanAt(began + 2 * HOUR + MINUTE);
    await expectRoom(100);
  });

  test.each([[7, 0], [8, 1], [14, 1], [15, 2]])("is ended when a run can still make %i calls: %i of two", async (calls, ended) => {
    const began = Date.now();
    for (let i = 0; i < 2; i++) await open(inParts(40));
    const deps = { ...runtime.deps, sessions: runtime.deps.uploadSessions };
    expect(await endExpiredUploads(deps, new SubrequestBudget(calls), began + 2 * HOUR + MINUTE)).toBe(ended);
    expect(inStore.size).toBe(2 - ended);
  });

  test("is not reported as ended while the store does not abort it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const began = Date.now();
    await open(inParts(80));
    vi.spyOn(runtime.deps.presignedUrls!, "abortMultipartUpload").mockRejectedValue(new Error("503"));
    const deps = { ...runtime.deps, sessions: runtime.deps.uploadSessions };
    expect(await endExpiredUploads(deps, new SubrequestBudget(100), began + 2 * HOUR + MINUTE)).toBe(0);
  });

  test("does not end a direct upload that takes hours", async () => {
    const began = Date.now();
    const { blobRefs } = runtime.deps;
    await blobRefs.reserve({ key: "assets/slow/f.bin", rowId: "slow" }, began);
    await cleanAt(began + 5 * HOUR);
    expect((await blobRefs.find("assets/slow/f.bin"))?.state).toBe("uploading");
  });
});

describe("the life of a link", () => {
  test("follows the room that is left when the declared size is larger", async () => {
    const GIB = 1024 ** 3;
    await start({ STORAGE_QUOTA_PROJECT_BYTES: String(16 * GIB) });
    await runtime.deps.projects.save({ id: "a", name: "a", createdAt: 1, updatedAt: 1, ownerId: "u1" });
    await open({ filename: "a.json", size: 1024 * GIB, partCount: 2, contentEncoding: "gzip" });
    expect(lifetimes).toEqual([8192, 8192]);
  });

  test("of a new version follows the scope with the least room", async () => {
    const GIB = 1024 ** 3;
    await start({ STORAGE_QUOTA_PROJECT_BYTES: String(32 * GIB), STORAGE_QUOTA_WORKSPACE_BYTES: String(16 * GIB) });
    const { workspace } = (await call("POST", "/workspaces", JSON.stringify({ name: "W" }), { ...owner, ...JSON_TYPE })).body;
    await runtime.deps.projects.save({ id: "a", name: "a", createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: workspace.id });
    const { asset } = (await direct(1, "a")).body;
    const file = { filename: "a.json", size: 1024 * GIB, partCount: 2, contentEncoding: "gzip" };
    const { status } = await call("POST", `/assets/${asset.id}/uploads`, JSON.stringify(file), { ...owner, ...JSON_TYPE });
    expect(status).toBe(201);
    expect(lifetimes).toEqual([8192, 8192]);
  });

  test("is not changed without a quota", async () => {
    await start({});
    await runtime.deps.projects.save({ id: "a", name: "a", createdAt: 1, updatedAt: 1, ownerId: "u1" });
    await open({ filename: "a.json", size: 1024 ** 4, partCount: 2, contentEncoding: "gzip" });
    expect(lifetimes).toEqual([24 * 3600, 24 * 3600]);
  });

  test.each([undefined, 1])("of a single file is an hour, whatever size it declares: %s part", async (partCount) => {
    await start({});
    await runtime.deps.projects.save({ id: "a", name: "a", createdAt: 1, updatedAt: 1, ownerId: "u1" });
    expect((await open({ filename: "a.bin", size: 1024 ** 4, partCount, sha256: zeros(1) })).status).toBe(201);
    expect(lifetimes).toEqual([3600]);
  });
});

describe("an upload whose project or asset is deleted", () => {
  beforeEach(startWorkspace);

  /** An upload in a project of its own, or of a version. Returns its ID and key, and deletes what it belongs to. */
  async function orphan(target: "project" | "asset", file: { filename: string }) {
    if (target === "project") {
      const { uploadId } = (await open(file)).body;
      return { uploadId, key: `assets/${uploadId}/p.bin`, remove: () => call("DELETE", "/projects/a") };
    }
    const { asset } = (await direct(1, "a")).body;
    const { uploadId } = (await call("POST", `/assets/${asset.id}/uploads`, JSON.stringify(file), { ...owner, ...JSON_TYPE })).body;
    return { uploadId, key: `assets/${asset.id}/v/${uploadId}/p.bin`, remove: () => call("DELETE", `/assets/${asset.id}`) };
  }

  describe.each(["project", "asset"] as const)("%s", (target) => {
    test.each([
      ["arrived", "before"], ["missing", "before"], ["arrived", "after"], ["missing", "after"],
    ])("keeps its room until an hour after its link, with the file %s and a completion %s the link expired", async (file, at) => {
      const began = Date.now();
      const { uploadId, key, remove } = await orphan(target, single(80));
      await remove();
      if (file === "arrived") await arrive(key, 80);
      if (at === "after") vi.setSystemTime(began + 90 * MINUTE);
      expect((await complete(uploadId)).status).toBe(404);
      expect((await complete(uploadId)).status).toBe(404);
      await expectRoom(20);
      await cleanAt(began + 2 * HOUR - MINUTE);
      await expectRoom(20);
      await cleanAt(began + 2 * HOUR + MINUTE);
      await expectRoom(100);
      expect(await stored()).toEqual([]);
    });

    test.each([["", false], [" and the store has joined them", true]])("gives its room back at once when it came in parts%s", async (_, joined) => {
      const { uploadId, key, remove } = await orphan(target, inParts(80));
      await remove();
      if (joined) {
        inStore.clear();
        await arrive(key, 80);
      }
      expect((await complete(uploadId, [{ partNumber: 1, etag: "e" }])).status).toBe(404);
      await expectRoom(100);
      expect(inStore.size).toBe(0);
      expect(await runtime.deps.storage.head(key)).toBeNull();
    });
  });

  test("a caller who may not complete the upload of a project that is there ends nothing", async () => {
    const { uploadId } = (await open(inParts(80))).body;
    const res = await call("POST", `/assets/uploads/${uploadId}/complete`, undefined, {});
    expect(res.status).toBe(404);
    await expectRoom(20);
    expect(inStore.size).toBe(1);
  });
});

describe("cancelling an upload", () => {
  const cancel = async (id: string, headers = owner) => (await call("DELETE", `/assets/uploads/${id}`, undefined, headers)).status;
  const part = [{ partNumber: 1, etag: "e" }];

  test("in parts gives the room back at once, and nothing can complete it", async () => {
    await startWorkspace();
    const { uploadId } = (await open(inParts(80))).body;
    expect(await cancel(uploadId)).toBe(204);
    await expectRoom(100);
    expect(inStore.size).toBe(0);
    expect((await complete(uploadId, part)).status).toBe(404);
    expect(await cancel(uploadId)).toBe(404);
  });

  test.each(["arrived", "missing"])("of a single file leaves the room taken while its link can take a file, with the first one %s", async (file) => {
    await startWorkspace();
    const began = Date.now();
    const { uploadId } = (await open(single(80))).body;
    if (file === "arrived") await arrive(`assets/${uploadId}/p.bin`, 80);
    expect(await cancel(uploadId)).toBe(204);
    expect((await complete(uploadId)).status).toBe(404);
    await expectRoom(20);
    await cleanAt(began + 2 * HOUR + MINUTE);
    await expectRoom(100);
    expect(await stored()).toEqual([]);
  });

  test("of a new version leaves the asset as it is", async () => {
    await startWorkspace();
    const { asset } = (await direct(1, "a")).body;
    const { uploadId } = (await call("POST", `/assets/${asset.id}/uploads`, JSON.stringify(inParts(80)), { ...owner, ...JSON_TYPE })).body;
    expect(await cancel(uploadId, {})).toBe(404);
    await expectRoom(19);
    expect(await cancel(uploadId)).toBe(204);
    await expectRoom(99);
    expect((await call("GET", `/assets/${asset.id}`)).status).toBe(200);
  });

  test("is refused to everyone who may not complete it, as if it did not exist", async () => {
    await startWorkspace();
    const { uploadId } = (await open(inParts(80))).body;
    for (const headers of [{}, await signedIn("u2")]) expect(await cancel(uploadId, headers)).toBe(404);
    expect(await cancel("0123456789abcdef")).toBe(404);
    expect(inStore.size).toBe(1);
    expect((await complete(uploadId, part)).status).toBe(201);
  });

  test("of an anonymous upload is for the session that started it, while anonymous uploads are on", async () => {
    await start({});
    const { uploadId } = (await open(inParts(80), null)).body;
    const { sessionId } = (await runtime.deps.uploadSessions.find(uploadId))!;
    const { uploadId: another } = (await open(inParts(1), null)).body;
    const other = (await runtime.deps.uploadSessions.find(another))!.sessionId!;
    for (const headers of [{}, owner, { "X-Session-Id": other }]) expect(await cancel(uploadId, headers)).toBe(404);
    runtime.deps.anonymousUploadEnabled = false;
    expect(await cancel(uploadId, { "X-Session-Id": sessionId! })).toBe(404);
    expect(inStore.size).toBe(2);
    runtime.deps.anonymousUploadEnabled = true;
    expect(await cancel(uploadId, { "X-Session-Id": sessionId! })).toBe(204);
    expect(inStore.size).toBe(1);
  });

  test.each([["one part", single(80), undefined], ["parts", inParts(80), part]])("does not touch an upload in %s that is completed already", async (_, file, parts) => {
    await startWorkspace();
    const { uploadId } = (await open(file)).body;
    const session = (await runtime.deps.uploadSessions.find(uploadId))!;
    if (!parts) await arrive(`assets/${uploadId}/p.bin`, 80);
    const { status, body: { asset } } = await complete(uploadId, parts);
    expect(status).toBe(201);
    // The store of sessions may show one for a while after it was deleted.
    await runtime.deps.uploadSessions.save(session, 3600);
    expect(await cancel(uploadId)).toBe(204);
    expect((await call("GET", `/assets/${uploadId}`)).status).toBe(200);
    expect(await stored()).toEqual([`assets/${uploadId}/p.bin`]);
    await expectRoom(100 - asset.size);
  });

  test.each([
    ["asset", "one part", single(80)], ["asset", "parts", inParts(80)], ["version", "one part", single(80)], ["version", "parts", inParts(80)],
  ])("leaves the file of an %s that a release without the ledger has recorded, sent in %s", async (target, _, file) => {
    await startWorkspace();
    const began = Date.now();
    const { asset } = (await direct(1, "a")).body;
    const { uploadId } = target === "asset" ? (await open(file)).body
      : (await call("POST", `/assets/${asset.id}/uploads`, JSON.stringify(file), { ...owner, ...JSON_TYPE })).body;
    const key = target === "asset" ? `assets/${uploadId}/p.bin` : `assets/${asset.id}/v/${uploadId}/p.bin`;
    inStore.clear();
    await arrive(key, 80);
    const row = { id: uploadId, filename: "p.bin", contentType: "application/octet-stream", size: 80, createdAt: began };
    const { metadata, versions } = runtime.deps;
    if (target === "asset") await metadata.save({ ...row, projectId: "a", expiresAt: 0 }, 0);
    else await versions.save({ ...row, assetId: asset.id, version: 2 });
    expect(await cancel(uploadId)).toBe(204);
    expect(await runtime.deps.blobRefs.find(key)).toMatchObject({ state: "uploading" });
    expect(await stored()).toContain(key);
    for (const hours of [3, 27]) await cleanAt(began + hours * HOUR);
    expect(await stored()).toContain(key);
    expect(await runtime.deps.blobRefs.find(key)).toBeNull();
  });

  test("of a zip stops its completion that is under way, and leaves neither the zip nor its index", async () => {
    await start({});
    await runtime.deps.projects.save({ id: "a", name: "a", createdAt: 1, updatedAt: 1, ownerId: "u1" });
    const began = Date.now();
    const zip = writeZip(Array.from({ length: 10_000 }, (_, i) => ({ name: `tiles/${i}/${"n".repeat(80)}.json`, data: new Uint8Array(1) })));
    const { uploadId } = (await open({ filename: "p.zip", size: zip.byteLength, sha256: createHash("sha256").update(zip).digest("hex") })).body;
    await runtime.deps.storage.put(`assets/${uploadId}/p.zip`, new Blob([zip as BlobPart]).stream(), "application/zip", zip.byteLength);
    const createAsset = runtime.deps.writes.createAsset.bind(runtime.deps.writes);
    runtime.deps.recordAs = () => runtime.deps;
    runtime.deps.writes.createAsset = async (input) => {
      expect(await stored()).toHaveLength(2);
      expect(await cancel(uploadId)).toBe(204);
      return createAsset(input);
    };
    expect((await complete(uploadId)).status).toBe(404);
    expect(await runtime.deps.metadata.find(uploadId)).toBeNull();
    await cleanAt(began + 26 * HOUR);
    expect(await stored()).toEqual([]);
  });

  test.each(["asset", "version"])("of a single file holds for a completion that still finds the session of the %s", async (target) => {
    await startWorkspace();
    const began = Date.now();
    const { asset } = (await direct(1, "a")).body;
    const { uploadId } = target === "asset" ? (await open(single(80))).body
      : (await call("POST", `/assets/${asset.id}/uploads`, JSON.stringify(single(80)), { ...owner, ...JSON_TYPE })).body;
    const key = target === "asset" ? `assets/${uploadId}/p.bin` : `assets/${asset.id}/v/${uploadId}/p.bin`;
    const session = (await runtime.deps.uploadSessions.find(uploadId))!;
    for (let i = 0; i < 2; i++) {
      expect(await cancel(uploadId)).toBe(204);
      await runtime.deps.uploadSessions.save(session, 3600);
    }
    await arrive(key, 80);
    expect((await complete(uploadId)).status).toBe(404);
    await expectRoom(19);
    await cleanAt(began + 2 * HOUR - MINUTE);
    await expectRoom(19);
    await cleanAt(began + 2 * HOUR + MINUTE);
    await expectRoom(99);
    expect(await stored()).toEqual([`assets/${asset.id}/f.bin`]);
  });

  test("of a single file without a quota leaves nothing after a day", async () => {
    await start({});
    const began = Date.now();
    const { uploadId } = (await open(single(80), null)).body;
    const { sessionId } = (await runtime.deps.uploadSessions.find(uploadId))!;
    await arrive(`assets/${uploadId}/p.bin`, 80);
    expect(await cancel(uploadId, { "X-Session-Id": sessionId! })).toBe(204);
    await cleanAt(began + 26 * HOUR);
    expect(await stored()).toEqual([]);
    expect(await runtime.deps.blobRefs.find(`assets/${uploadId}/p.bin`)).toBeNull();
  });

  test("in parts answers a completion that began before it with 404", async () => {
    await startWorkspace();
    const { uploadId } = (await open(inParts(80))).body;
    const { storage } = runtime.deps;
    const head = storage.head.bind(storage);
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      const found = await head(key);
      expect(await cancel(uploadId)).toBe(204);
      return found;
    });
    expect((await complete(uploadId, part)).status).toBe(404);
    await expectRoom(100);
  });

  test("does not hide a failure of the store while the parts are joined", async () => {
    await startWorkspace();
    const { uploadId } = (await open(inParts(80))).body;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(runtime.deps.presignedUrls!, "completeMultipartUpload").mockRejectedValueOnce(new Error("503"));
    const res = await app.fetch(new Request(`http://localhost/api/v1/assets/uploads/${uploadId}/complete`, { method: "POST", body: JSON.stringify({ parts: part }), headers: { ...owner, ...JSON_TYPE } }));
    expect(res.status).toBe(500);
    expect((await complete(uploadId, part)).status).toBe(201);
  });

  test("says so when the store does not abort it, and works later", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await startWorkspace();
    const { uploadId } = (await open(inParts(80))).body;
    vi.spyOn(runtime.deps.presignedUrls!, "abortMultipartUpload").mockRejectedValueOnce(new Error("503"));
    expect(await call("DELETE", `/assets/uploads/${uploadId}`)).toMatchObject({
      status: 503, body: { status: 503, code: "upload_cancel_unconfirmed" },
    });
    await expectRoom(20);
    expect(await cancel(uploadId)).toBe(204);
    await expectRoom(100);
  });
});

describe("an upload that is refused", () => {
  type File = { size: number; type?: { contentEncoding?: string; sha256?: string } };
  // What is declared, what arrives, the answer, and the room that is held until then.
  const refusals: [string, object, File, number, number][] = [
    ["too large", {}, { size: 81 }, 422, 80],
    ["not gzip", { contentEncoding: "gzip" }, { size: 80, type: { contentEncoding: "gzip" } }, 400, 100],
    ["another file", { sha256: zeros(1) }, { size: 80, type: { sha256: zeros(80) } }, 422, 80],
  ];
  const inOne = refusals.flatMap((refusal) => (["asset", "version"] as const).map((target) => [target, ...refusal] as const));
  // The store has no hash of a file that came in parts.
  const parts = inOne.filter(([, name]) => name !== "another file");

  beforeEach(startWorkspace);

  async function send(target: "asset" | "version", declared: object, { size, type }: File) {
    const asset = target === "version" && (await direct(1, "a")).body.asset;
    const { status, body: { uploadId } } = !asset ? await open(declared)
      : await call("POST", `/assets/${asset.id}/uploads`, JSON.stringify(declared), { ...owner, ...JSON_TYPE });
    expect(status).toBe(201);
    const key = asset ? `assets/${asset.id}/v/${uploadId}/p.bin` : `assets/${uploadId}/p.bin`;
    await runtime.deps.storage.put(key, body(size), "application/octet-stream", size, type);
    return { uploadId, key, used: asset ? 1 : 0, others: asset ? [`assets/${asset.id}/f.bin`] : [] };
  }

  test.each(inOne)("in one part, as %s and %s, keeps its room and its bytes until an hour after its link", async (target, _, declared, file, status, held) => {
    const began = Date.now();
    const { uploadId, key, used, others } = await send(target, { ...single(80), ...declared }, file);
    const answer = await complete(uploadId);
    expect(answer.status).toBe(status);
    const session = await runtime.deps.uploadSessions.find(uploadId);
    expect(await complete(uploadId)).toEqual(answer);
    const free = Math.max(0, 100 - held - used);
    await expectRoom(free);
    // The right file does not help any more.
    await runtime.deps.storage.delete(key);
    await arrive(key, 80);
    expect(await complete(uploadId)).toEqual(answer);
    // Nor does a record of the session from before the refusal.
    await runtime.deps.uploadSessions.save({ ...session!, refused: undefined }, 3600);
    expect((await complete(uploadId)).status).not.toBe(201);
    await cleanAt(began + 2 * HOUR - MINUTE);
    await expectRoom(free);
    await cleanAt(began + 2 * HOUR + MINUTE);
    await expectRoom(100 - used);
    expect(await stored()).toEqual(others);
  });

  test.each(parts)("in parts, as %s and %s, gives back its room and its bytes at once", async (target, _, declared, file, status) => {
    const { uploadId, used, others } = await send(target, { ...inParts(80), ...declared }, file);
    const answer = await complete(uploadId);
    expect(answer.status).toBe(status);
    expect(await stored()).toEqual(others);
    await expectRoom(100 - used);
    expect(await complete(uploadId)).toEqual(answer);
  });

  test.each(["asset", "version"] as const)("in parts as %s keeps its room while its bytes cannot be deleted, and a retry deletes them", async (target) => {
    const { uploadId, used, others } = await send(target, inParts(80), { size: 81 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const remove = vi.spyOn(runtime.deps.storage, "delete").mockRejectedValue(new Error("503"));
    expect((await complete(uploadId)).status).toBe(422);
    expect((await complete(uploadId)).status).toBe(422);
    remove.mockRestore();
    await expectRoom(20 - used);
    expect((await complete(uploadId)).status).toBe(422);
    await expectRoom(100 - used);
    expect(await stored()).toEqual(others);
  });

  test.each([["one part", single(80)], ["parts", inParts(80)]])("in %s keeps its room for as long as the store does not delete it", async (_, file) => {
    const began = Date.now();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { uploadId } = await send("asset", { ...file, contentEncoding: "gzip" }, { size: 80, type: { contentEncoding: "gzip" } });
    const { storage } = runtime.deps;
    const refuse = vi.spyOn(storage, "delete").mockRejectedValue(new Error("503"));
    const refuseMany = storage.deleteMany && vi.spyOn(storage as Required<typeof storage>, "deleteMany").mockRejectedValue(new Error("503"));
    expect((await complete(uploadId)).status).toBe(400);
    for (const hours of [3, 27, 50]) {
      await cleanAt(began + hours * HOUR);
      expect((await direct(1, "b")).status).toBe(413);
    }
    refuse.mockRestore();
    refuseMany?.mockRestore();
    await cleanAt(began + 76 * HOUR);
    await expectRoom(100);
    expect(await stored()).toEqual([]);
  });

  test.each([["one part", single(80), 204], ["parts", inParts(80), 503]])("in %s keeps its room while the sweep cannot delete it, also when it is ended again", async (_, file, first) => {
    const began = Date.now();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { uploadId, key } = await send("asset", { ...file, contentEncoding: "gzip" }, { size: 80, type: { contentEncoding: "gzip" } });
    const session = (await runtime.deps.uploadSessions.find(uploadId))!;
    const { storage } = runtime.deps;
    const again = [vi.spyOn(storage, "delete"), vi.spyOn(storage as Required<typeof storage>, "deleteMany")].map((spy) => spy.mockRejectedValue(new Error("503")));
    const cancel = async () => {
      await runtime.deps.uploadSessions.save(session, HOUR);
      return (await call("DELETE", `/assets/uploads/${uploadId}`)).status;
    };
    expect(await cancel()).toBe(first);
    await cleanAt(began + 25 * HOUR + MINUTE);
    expect(await runtime.deps.blobRefs.find(key)).toMatchObject({ state: "deleting" });
    expect(await cancel()).toBe(503);
    await runtime.deps.uploadSessions.save(session, HOUR);
    expect((await complete(uploadId)).status).toBe(400);
    expect((await direct(1, "b")).status).toBe(413);
    for (const spy of again) spy.mockRestore();
    expect(await cancel()).toBe(204);
    await expectRoom(100);
    expect(await stored()).toEqual([]);
  });

  test("keeps its room when one cleanup runs into the failed delete of another", async () => {
    const began = Date.now();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { uploadId } = await send("asset", single(80), { size: 81 });
    expect((await complete(uploadId)).status).toBe(422);
    const { storage, blobRefs } = runtime.deps;
    const broken = [vi.spyOn(storage, "delete"), vi.spyOn(storage as Required<typeof storage>, "deleteMany")].map((spy) => spy.mockRejectedValue(new Error("503")));
    const list = blobRefs.listExpiredUploads.bind(blobRefs);
    vi.spyOn(blobRefs, "listExpiredUploads").mockImplementationOnce(async (...args) => {
      const due = await list(...args);
      expect(due).toHaveLength(1);
      await handleScheduled(runtime.deps);
      return due;
    });
    await cleanAt(began + 40 * HOUR);
    expect((await direct(21, "b")).status).toBe(413);
    for (const spy of broken) spy.mockRestore();
    await cleanAt(began + 40 * HOUR + MINUTE);
    await expectRoom(100);
    expect(await stored()).toEqual([]);
  });

  test("gets the same answer until its record is gone", async () => {
    const began = Date.now();
    const { uploadId } = await send("asset", inParts(80), { size: 81 });
    const answer = await complete(uploadId);
    vi.setSystemTime(began + 26 * HOUR - MINUTE);
    expect(await complete(uploadId)).toEqual(answer);
    vi.setSystemTime(began + 26 * HOUR + MINUTE);
    expect((await complete(uploadId)).status).toBe(404);
  });

  test("leaves the version of a completion that was faster", async () => {
    const { uploadId, key } = await send("version", single(80), { size: 80 });
    const { storage } = runtime.deps;
    const head = storage.head.bind(storage);
    vi.spyOn(storage, "head").mockImplementationOnce(async (name) => {
      expect((await complete(uploadId)).status).toBe(201);
      return { ...(await head(name))!, size: 81 };
    });
    expect((await complete(uploadId)).status).toBe(201);
    expect(await stored()).toContain(key);
    await expectRoom(19);
  });

  test("again and again never leaves more in the store than the quota", async () => {
    const began = Date.now();
    const answers: number[] = [];
    for (let i = 0; i < 4; i++) {
      const { status, body: { uploadId } } = await open({ ...single(40), sha256: zeros(1) });
      answers.push(status);
      if (status !== 201) continue;
      await runtime.deps.storage.put(`assets/${uploadId}/p.bin`, body(40), "application/octet-stream", 40, { sha256: zeros(40) });
      expect((await complete(uploadId)).status).toBe(422);
    }
    expect(answers).toEqual([201, 201, 413, 413]);
    expect(await stored()).toHaveLength(2);
    await cleanAt(began + 2 * HOUR + MINUTE);
    expect(await stored()).toEqual([]);
    await expectRoom(100);
  });
});

describe("the room of an upload that is over", () => {
  test.each(["cancelled", "completed and deleted", "stored already"])("does not count again while the sweep takes its key: %s", async (how) => {
    await start({ STORAGE_QUOTA_WORKSPACE_BYTES: "100", BLOB_STORAGE_ENABLED: "true" });
    const { workspace } = (await call("POST", "/workspaces", JSON.stringify({ name: "W" }), { ...owner, ...JSON_TYPE })).body;
    for (const id of ["a", "b"]) await runtime.deps.projects.save({ id, name: id, createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: workspace.id });
    const began = Date.now();
    if (how === "stored already") {
      const { status } = await call("POST", "/assets", new Uint8Array(30), {
        ...owner, "X-Project-Id": "b", "Content-Type": "application/octet-stream", "Content-Length": "30", "X-Filename": "f.bin", "X-Content-SHA256": zeros(30),
      });
      expect(status).toBe(201);
    }
    const { uploadId } = (await open(how === "cancelled" ? inParts(30) : single(30))).body;
    const key = `assets/${uploadId}/p.bin`;
    if (how !== "cancelled") {
      await runtime.deps.storage.put(key, body(30), "application/octet-stream", 30, { sha256: zeros(30) });
      expect((await complete(uploadId)).status).toBe(201);
    }
    if (how !== "stored already") await call("DELETE", how === "cancelled" ? `/assets/uploads/${uploadId}` : `/assets/${uploadId}`);
    expect(await runtime.deps.blobRefs.find(key)).toMatchObject({ state: "retired" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { storage } = runtime.deps;
    for (const spy of [vi.spyOn(storage, "delete"), vi.spyOn(storage as Required<typeof storage>, "deleteMany")]) spy.mockRejectedValue(new Error("503"));
    await cleanAt(began + 50 * HOUR);
    expect(await runtime.deps.blobRefs.find(key)).toMatchObject({ state: "deleting" });
    expect((await direct(how === "stored already" ? 40 : 100, "b")).status).toBe(201);
  });
});

describe("a file that is sent again after its asset was deleted", () => {
  type Way = "asset" | "version" | "first version" | "stored already";
  const ways: [Way, string][] = (["asset", "version", "first version", "stored already"] as const).flatMap((way): [Way, string][] =>
    way === "stored already" ? [[way, "true"]] : [[way, "false"], [way, "true"]]);
  let began: number;

  async function finished(way: Way, blobStorage: string) {
    await start({ STORAGE_QUOTA_WORKSPACE_BYTES: "100", BLOB_STORAGE_ENABLED: blobStorage, ORIGINAL_VERSIONS: "on" });
    const { workspace } = (await call("POST", "/workspaces", JSON.stringify({ name: "W" }), { ...owner, ...JSON_TYPE })).body;
    for (const id of ["a", "b"]) await runtime.deps.projects.save({ id, name: id, createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: workspace.id });
    began = Date.now();
    const parent = way === "version" ? (await direct(1, "a")).body.asset.id : null;
    if (way === "stored already") {
      const { status } = await call("POST", "/assets", new Uint8Array(30), {
        ...owner, "X-Project-Id": "b", "Content-Type": "application/octet-stream", "Content-Length": "30", "X-Filename": "f.bin", "X-Content-SHA256": zeros(30),
      });
      expect(status).toBe(201);
    }
    const { uploadId } = !parent ? (await open(single(30))).body
      : (await call("POST", `/assets/${parent}/uploads`, JSON.stringify(single(30)), { ...owner, ...JSON_TYPE })).body;
    const key = parent ? `assets/${parent}/v/${uploadId}/p.bin` : `assets/${uploadId}/p.bin`;
    const send = () => runtime.deps.storage.put(key, body(30), "application/octet-stream", 30, { sha256: zeros(30) });
    await send();
    expect((await complete(uploadId)).status).toBe(201);
    const remove = async () => {
      if (way === "first version") {
        expect((await call("POST", `/assets/${uploadId}`, new Uint8Array(1), { ...owner, "Content-Type": "application/octet-stream", "Content-Length": "1", "X-Filename": "f.bin" })).status).toBe(201);
      }
      const first = way === "first version" && (await call("GET", `/assets/${uploadId}/versions`)).body.versions.at(-1).id;
      const path = first ? `/assets/${uploadId}/versions/${first}` : parent ? `/assets/${parent}/versions/${uploadId}` : `/assets/${uploadId}`;
      expect((await call("DELETE", path)).status).toBe(204);
    };
    const there = async () => (await stored()).includes(key);
    return { key, send, remove, there };
  }

  test.each(ways)("is deleted an hour after its link, and one that arrives later by the sweep: %s, stored by hash: %s", async (way, blobStorage) => {
    const { key, send, remove, there } = await finished(way, blobStorage);
    await remove();
    expect(await there()).toBe(false);
    await send();
    await cleanAt(began + 2 * HOUR - MINUTE);
    expect(await there()).toBe(true);
    await cleanAt(began + 2 * HOUR + MINUTE);
    expect(await there()).toBe(false);
    await send();
    await cleanAt(began + 26 * HOUR);
    expect(await there()).toBe(false);
    expect(await runtime.deps.blobRefs.find(key)).toBeNull();
  });

  test("is looked for once, and not at all when the link was over before the delete", async () => {
    for (const [minutes, looks] of [[30, 1], [61, 0]]) {
      const { key, remove } = await finished("asset", "false");
      vi.setSystemTime(began + minutes * MINUTE);
      await remove();
      const { storage } = runtime.deps;
      const deleted: string[] = [];
      const deleteMany = storage.deleteMany!.bind(storage);
      vi.spyOn(storage as Required<typeof storage>, "deleteMany").mockImplementation(async (keys) => {
        deleted.push(...keys);
        return deleteMany(keys);
      });
      for (const hours of [2.1, 2.2, 3, 12, 20]) await cleanAt(began + hours * HOUR);
      expect(deleted.filter((k) => k === key)).toHaveLength(looks);
    }
  });

  test("is looked for again when the store did not delete it", async () => {
    const { send, remove, there } = await finished("asset", "false");
    await remove();
    await send();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { storage } = runtime.deps;
    const broken = [vi.spyOn(storage, "delete"), vi.spyOn(storage as Required<typeof storage>, "deleteMany")].map((spy) => spy.mockRejectedValue(new Error("503")));
    await cleanAt(began + 2 * HOUR + MINUTE);
    for (const spy of broken) spy.mockRestore();
    expect(await there()).toBe(true);
    await cleanAt(began + 2 * HOUR + 2 * MINUTE);
    expect(await there()).toBe(false);
  });

  test("the file stays for its readers while an asset that now uses a stored copy is there", async () => {
    const { there } = await finished("stored already", "true");
    await cleanAt(began + 24 * HOUR);
    expect(await there()).toBe(true);
    await cleanAt(began + 26 * HOUR);
    expect(await there()).toBe(false);
  });

  test("the file stays when a release without the ledger has recorded it", async () => {
    const { key, send, remove, there } = await finished("asset", "false");
    const id = key.split("/")[1]!;
    const row = (await runtime.deps.metadata.find(id))!;
    await remove();
    await send();
    await runtime.deps.metadata.save(row, 0);
    for (const hours of [2.1, 27]) await cleanAt(began + hours * HOUR);
    expect(await there()).toBe(true);
  });
});

describe("anonymous uploads", () => {
  test("one session takes at most a quarter of their quota", async () => {
    await start({ STORAGE_QUOTA_ANONYMOUS_BYTES: "400" });
    expect((await open(single(101), null)).status).toBe(413);
    const compressed = { filename: "a.json", size: 1_000_000, partCount: 2, contentEncoding: "gzip" };
    for (let i = 0; i < 3; i++) expect((await open(compressed, null)).status).toBe(201);
    expect((await open(single(100), null)).status).toBe(201);
    expect((await open(single(1), null)).status).toBe(413);
    expect((await direct(400, null)).status).toBe(201);
  });

  test("a link lives no longer than the room of one session takes", async () => {
    const GIB = 1024 ** 3;
    await start({ STORAGE_QUOTA_ANONYMOUS_BYTES: String(100 * GIB) });
    const compressed = (size: number) => open({ filename: "a.json", size: size * GIB, partCount: 2, contentEncoding: "gzip" }, null);
    await compressed(1000);
    expect(lifetimes).toEqual([25 * 512, 25 * 512]);
    for (const size of [25, 25, 24]) await open({ filename: "a.bin", size: size * GIB, partCount: 2 }, null);
    lifetimes = [];
    await compressed(1000);
    expect(lifetimes).toEqual([3600, 3600]);
  });

  test("the smallest quota has room for one session", async () => {
    await start({ STORAGE_QUOTA_ANONYMOUS_BYTES: "1" });
    expect((await open(single(1), null)).status).toBe(201);
    expect((await open(single(1), null)).status).toBe(413);
  });

  test("a session that began before they were turned off is not completed", async () => {
    await start({});
    const { uploadId } = (await open(single(10), null)).body;
    await arrive(`assets/${uploadId}/p.bin`, 10);
    const { sessionId } = (await runtime.deps.uploadSessions.find(uploadId))!;
    const finish = () => call("POST", `/assets/uploads/${uploadId}/complete`, undefined, { "X-Session-Id": sessionId! });
    runtime.deps.anonymousUploadEnabled = false;
    expect((await finish()).status).toBe(404);
    expect(await runtime.deps.metadata.find(uploadId)).toBeNull();
    runtime.deps.anonymousUploadEnabled = true;
    expect((await finish()).status).toBe(201);
  });
});
