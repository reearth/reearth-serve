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
  owner = { Authorization: `Bearer ${await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject("u1").setExpirationTime("100h").sign(SECRET)}` };
}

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

  test("does not keep the others from ending when the store fails for it, and leaves no bytes a day later", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const began = Date.now();
    for (let i = 0; i < 2; i++) await arrive(`assets/${(await open(single(40))).body.uploadId}/p.bin`, 40);
    vi.spyOn(runtime.deps.storage, "delete").mockRejectedValueOnce(new Error("503"));
    await cleanAt(began + 2 * HOUR + MINUTE);
    await expectRoom(100);
    expect(await stored()).toHaveLength(1);
    await cleanAt(began + 27 * HOUR);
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
    const compressed = (size: number) => open({ filename: "a.json", size: size * GIB, partCount: 1, contentEncoding: "gzip", sha256: zeros(1) }, null);
    await compressed(1000);
    expect(lifetimes).toEqual([25 * 512]);
    for (const size of [25, 25, 24]) await open({ filename: "a.bin", size: size * GIB, partCount: 2 }, null);
    lifetimes = [];
    await compressed(1000);
    expect(lifetimes).toEqual([3600]);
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
