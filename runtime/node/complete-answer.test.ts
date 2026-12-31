// A completion answers when its row is written, and the session of the upload
// goes after the answer. When that fails or is cut off, the session stays until
// its time to live. Runs through the real routes and the SQLite stores.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { runCron } from "./cron";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const ISSUER = "https://issuer.example.test/";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NAME = "f.tar";
const BODY = "the client's bytes";
const SHA = createHash("sha256").update(BODY).digest("hex");
const PARTS = JSON.stringify({ parts: [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }] });

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let owner: Record<string, string>;
let left: Promise<void>[];
let sent: string[];
/** The parts that the store has not joined, by key. */
let open: Set<string>;
/** Whether the store tells the hash of a file. Otherwise a job has to verify it. */
let hashes: boolean;

const signedIn = async (user: string): Promise<Record<string, string>> =>
  ({ Authorization: `Bearer ${await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject(user).setExpirationTime("1000h").sign(SECRET)}` });

async function call(method: string, path: string, payload?: string, headers = owner) {
  const res = await app.fetch(new Request(`http://localhost${path}`, { method, body: payload, headers: { ...headers, ...(payload && { "Content-Type": "application/json" }) } }));
  const text = await res.text();
  return { status: res.status, sessionId: res.headers.get("X-Session-Id"), text, body: text.startsWith("{") ? JSON.parse(text) : null };
}

const store = (key: string) => runtime.deps.storage.put(key, new Blob([BODY]).stream(), "application/x-tar", BODY.length);

async function start() {
  runtime = buildNodeRuntime({
    BASE_URL: "https://localhost", SIGNING_SECRET: "x".repeat(32), ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: "true",
    INTERNAL_API_SECRET: "s".repeat(32), STORAGE_QUOTA_WORKSPACE_BYTES: "10000",
  });
  const { deps } = runtime;
  [left, sent, open, hashes] = [[], [], new Set(), false];
  const head = deps.storage.head.bind(deps.storage);
  deps.storage.head = async (key) => {
    const found = await head(key);
    return found && { ...found, sha256: hashes ? found.sha256 : undefined };
  };
  const { afterAnswer } = deps;
  deps.afterAnswer = (work) => { left.push(work); afterAnswer?.(work); };
  deps.presignedUrls = {
    generatePutUrl: async (key) => ({ url: `https://store.example/${key}`, headers: {} }),
    createMultipartUpload: async (key) => { open.add(key); return "mpu"; },
    generateUploadPartUrl: async (key) => `https://store.example/${key}`,
    completeMultipartUpload: async (key) => { if (!open.delete(key)) throw new Error("NoSuchUpload"); await store(key); },
    // As the stores do for an upload that is over.
    abortMultipartUpload: async (key) => { open.delete(key); },
  };
  for (const name of ["extractionQueue", "verificationQueue"] as const) {
    const send = deps[name]?.send.bind(deps[name]) as ((message: unknown) => Promise<void>) | undefined;
    deps[name] = { send: async (message: { assetId: string; versionId?: string }) => { sent.push(`${name} ${message.versionId ?? message.assetId}`); await send?.(message); } } as never;
  }
  deps.auth = { issuer: ISSUER, jwks: (async () => SECRET) as unknown as JWTVerifyGetKey };
  app = createApp(deps);
  owner = await signedIn("u1");
  const { workspace } = (await call("POST", "/api/v1/workspaces", JSON.stringify({ name: "W" }))).body;
  await deps.projects.save({ id: "p", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: workspace.id });
}

type Target = "asset" | "version";
type Upload = { id: string; key: string; asset: string; address: string; parts?: string; headers: Record<string, string> };

/** An upload that has arrived in the store and is not completed. */
async function uploaded(target: Target, sentIn: "one part" | "parts", headers: Record<string, string> = { ...owner, "X-Project-Id": "p" }, declared = sentIn === "parts" ? undefined : SHA): Promise<Upload> {
  let asset = "";
  if (target === "version") {
    const first = await uploaded("asset", "one part", headers);
    // An asset takes no version while its own hash is verified.
    hashes = true;
    expect((await complete(first)).status).toBe(201);
    hashes = false;
    asset = first.id;
    [left.length, sent.length] = [0, 0];
  }
  const { status, body } = await call("POST", asset ? `/api/v1/assets/${asset}/uploads` : "/api/v1/assets/uploads", JSON.stringify({
    filename: NAME, contentType: "application/x-tar", size: BODY.length, contentEncoding: "identity",
    ...(sentIn === "parts" && { partCount: 2 }), sha256: declared,
  }), headers);
  expect(status).toBe(201);
  const id = body.uploadId as string;
  const key = asset ? `assets/${asset}/v/${id}/${NAME}` : `assets/${id}/${NAME}`;
  if (sentIn === "one part") await store(key);
  return { id, key, asset: asset || id, address: asset ? `/api/v1/assets/${asset}/versions/${id}` : `/api/v1/assets/${id}`, headers, ...(sentIn === "parts" && { parts: PARTS }) };
}

const complete = ({ id, parts, headers }: Upload, by = headers) => call("POST", `/api/v1/assets/uploads/${id}/complete`, parts, by);
const cancel = ({ id, headers }: Upload, by = headers) => call("DELETE", `/api/v1/assets/uploads/${id}`, undefined, by);
const session = ({ id }: Upload) => runtime.deps.uploadSessions.find(id);
const file = async ({ id, headers }: Upload) => (await call("GET", `/files/${id}/${NAME}`, undefined, headers)).text;
const used = async () => (await runtime.deps.storageUsage.get("project:p"))?.totalSize ?? 0;
const jobs = async ({ headers }: Upload) => ((await call("GET", "/api/v1/jobs", undefined, headers)).body.jobs as { id: string }[]).map(({ id }) => id).sort();

/** The runtime stops, or the store fails, before the session is gone. */
const LOST = {
  "fails": async () => { throw new Error("the key-value store is out"); },
  "is cut off": () => new Promise<void>(() => {}),
};
const lose = (how: keyof typeof LOST) => vi.spyOn(runtime.deps.uploadSessions, "delete").mockImplementation(LOST[how]);

/** Completed, with its session still there. */
async function completed(...args: Parameters<typeof uploaded>) {
  const upload = await uploaded(...args);
  const failing = lose("fails");
  const answer = await complete(upload);
  expect(answer.status).toBe(201);
  await Promise.all(left);
  failing.mockRestore();
  expect(await session(upload)).not.toBeNull();
  return { upload, answer };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  await start();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const UPLOADS = [["asset", "one part"], ["asset", "parts"], ["version", "one part"], ["version", "parts"]] as const;

describe.each(UPLOADS)("a new %s sent in %s", (target, sentIn) => {
  test("is answered when its row, usage and jobs are there, before the session is gone", async () => {
    const upload = await uploaded(target, sentIn);
    const before = await used();
    const remove = runtime.deps.uploadSessions.delete.bind(runtime.deps.uploadSessions);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(runtime.deps.uploadSessions, "delete").mockImplementation(async (id) => { await held; await remove(id); });

    expect((await complete(upload)).status).toBe(201);
    expect((await call("GET", upload.address)).status).toBe(200);
    expect(await used()).toBe(before + BODY.length);
    expect(sent).toEqual([`extractionQueue ${upload.id}`, `verificationQueue ${upload.id}`]);
    expect(await session(upload)).not.toBeNull();

    release();
    expect(left).toHaveLength(1);
    await Promise.all(left);
    expect(await session(upload)).toBeNull();
  });

  test("waits for the session to go where nothing runs after the answer, and does not fail with it", async () => {
    runtime.deps.afterAnswer = undefined;
    const upload = await uploaded(target, sentIn);
    const remove = runtime.deps.uploadSessions.delete.bind(runtime.deps.uploadSessions);
    vi.spyOn(runtime.deps.uploadSessions, "delete")
      .mockImplementationOnce(async (id) => { await new Promise((resolve) => setTimeout(resolve, 20)); await remove(id); })
      .mockImplementation(LOST.fails);
    expect((await complete(upload)).status).toBe(201);
    expect(await session(upload)).toBeNull();
    expect((await complete(await uploaded(target, sentIn))).status).toBe(201);
  });

  test("is answered with success only when its row was written", async () => {
    const upload = await uploaded(target, sentIn);
    const write = vi.spyOn(runtime.deps.writes, target === "asset" ? "createAsset" : "createVersion").mockRejectedValueOnce(new Error("the database is out"));
    vi.spyOn(runtime.deps, "recordAs").mockReturnValue(runtime.deps);
    expect((await complete(upload)).status).toBe(500);
    expect(write).toHaveBeenCalledOnce();
    expect((await call("GET", upload.address)).status).toBe(404);
    expect(left).toEqual([]);
    expect((await complete(upload)).status).toBe(201);
    expect((await call("GET", upload.address)).status).toBe(200);
  });

  test.each(["fails", "is cut off"] as const)("gives the same answer again when the removal of its session %s, and is counted once", async (how) => {
    const upload = await uploaded(target, sentIn);
    const before = await used();
    lose(how);
    const first = await complete(upload);
    expect(first.status).toBe(201);
    if (how === "fails") await expect(Promise.all(left)).resolves.toEqual([undefined]);
    const made = await jobs(upload);

    vi.mocked(runtime.deps.uploadSessions.delete).mockRestore();
    for (const kept of [true, false]) {
      expect(await session(upload) !== null).toBe(kept);
      expect(await complete(upload)).toMatchObject({ status: 201, body: first.body });
      await left.at(-1);
    }
    expect(await used()).toBe(before + BODY.length);
    expect(await jobs(upload)).toEqual(made);
    expect(sent).toEqual([`extractionQueue ${upload.id}`, `verificationQueue ${upload.id}`]);
  });

  test("is not brought back after its delete, whether the store still has the file or not", async () => {
    const { upload } = await completed(target, sentIn);
    const kept = (await session(upload))!;
    const before = await used();
    const failing = (["delete", "deleteMany"] as const).map((name) => vi.spyOn(runtime.deps.storage, name).mockRejectedValue(new Error("the store is out")));
    expect((await call("DELETE", upload.address)).status).toBe(204);
    expect(await runtime.deps.storage.head(upload.key)).not.toBeNull();
    for (let i = 0; i < 2; i++) expect((await complete(upload)).status).toBe(404);

    for (const spy of failing) spy.mockRestore();
    await runtime.deps.storage.delete(upload.key);
    await runtime.deps.uploadSessions.save(kept, 3600);
    for (let i = 0; i < 2; i++) expect((await complete(upload)).status).toBe(404);
    expect((await call("GET", upload.address)).status).toBe(404);
    expect(await used()).toBe(before - BODY.length);
  });

  test("is not given to another caller, nor to one who lost access", async () => {
    const { upload } = await completed(target, sentIn);
    const unknown = await call("POST", `/api/v1/assets/uploads/${"b".repeat(16)}/complete`);
    expect(unknown.status).toBe(404);
    for (const other of [await signedIn("u2"), { "X-Session-Id": "fedcba9876543210" }]) {
      const refused = await complete(upload, other);
      expect([refused.status, refused.text]).toEqual([404, unknown.text]);
      expect((await cancel(upload, other)).status).toBe(404);
    }
    const project = (await runtime.deps.projects.find("p"))!;
    await runtime.deps.projects.save({ ...project, ownerId: "u2", workspaceId: undefined });
    const refused = await complete(upload);
    expect([refused.status, refused.text]).toEqual([404, unknown.text]);
    expect(await runtime.deps.storage.head(upload.key)).not.toBeNull();
  });

  test("belongs to the anonymous session that sent it", async () => {
    const { sessionId } = await call("POST", "/api/v1/assets/uploads", JSON.stringify({ filename: "x", size: 1, partCount: 2 }), {});
    const { upload, answer } = await completed(target, sentIn, { "X-Session-Id": sessionId! });
    const other = (await call("POST", "/api/v1/assets/uploads", JSON.stringify({ filename: "x", size: 1, partCount: 2 }), {})).sessionId!;
    expect(other).not.toBe(sessionId);
    for (const by of [{ "X-Session-Id": other }, {}, owner] as Record<string, string>[]) {
      expect((await complete(upload, by)).status).toBe(404);
      expect((await cancel(upload, by)).status).toBe(404);
    }
    expect((await complete(upload)).body).toEqual(answer.body);
  });

  test("keeps its file when it is cancelled after it was completed, and when its link expires", async () => {
    for (const cancelled of [true, false]) {
      const { upload } = await completed(target, sentIn);
      const row = await runtime.deps.blobRefs.find(upload.key);
      if (cancelled) expect((await cancel(upload)).status).toBe(204);
      expect(await runtime.deps.blobRefs.find(upload.key)).toEqual(row);
      expect(await file(upload)).toBe(BODY);
      const before = await used();
      for (const wait of [2.5 * HOUR, DAY, DAY, DAY]) {
        vi.setSystemTime(Date.now() + wait);
        await handleScheduled(runtime.deps);
        expect(await file(upload)).toBe(BODY);
      }
      expect((await call("GET", upload.address)).status).toBe(200);
      expect(await used()).toBe(before);
      expect(await session(upload)).toBeNull();
    }
  });

  test("can be completed again and cancelled while its hash is verified, which then ends as usual", async () => {
    const { upload, answer } = await completed(target, sentIn);
    expect((answer.body.version ?? answer.body.asset).integrity).toBe("pending");
    const kept = (await session(upload))!;
    expect((await complete(upload)).body).toEqual(answer.body);
    await Promise.all(left);
    await runtime.deps.uploadSessions.save(kept, 3600);
    expect((await cancel(upload)).status).toBe(204);
    await runCron(runtime);
    const { body } = await call("GET", upload.address);
    expect(body.version ?? body.asset).toMatchObject({ integrity: "verified", sha256: SHA });
    expect(await file(upload)).toBe(BODY);
  });

  test("stays gone when it is completed again or cancelled after its hash was rejected", async () => {
    const { upload } = await completed(target, sentIn, undefined, SHA);
    const kept = (await session(upload))!;
    const size = await used();
    await runtime.deps.storage.put(upload.key, new Blob(["x".repeat(BODY.length)]).stream(), "application/x-tar", BODY.length);
    await runCron(runtime);
    expect((await call("GET", upload.address)).status).toBe(404);
    expect(await used()).toBe(size - BODY.length);

    for (const again of [false, true]) {
      if (again) await store(upload.key);
      await runtime.deps.uploadSessions.save(kept, 3600);
      expect((await complete(upload)).status).toBe(404);
      await runtime.deps.uploadSessions.save(kept, 3600);
      expect((await cancel(upload)).status).toBe(204);
    }
    expect((await call("GET", upload.address)).status).toBe(404);
    expect(await used()).toBe(size - BODY.length);
    if (target === "version") expect((await call("GET", `/api/v1/assets/${upload.asset}`)).status).toBe(200);
  });
});

test("an upload that shares stored bytes takes one reference to them, and keeps them when it is cancelled after it was completed", async () => {
  hashes = true;
  const direct = await app.fetch(new Request("http://localhost/api/v1/assets", {
    method: "POST", body: BODY, headers: { ...owner, "X-Project-Id": "p", "X-Filename": NAME, "X-Content-SHA256": SHA, "Content-Length": String(BODY.length) },
  }));
  expect(direct.status).toBe(201);
  const { upload } = await completed("asset", "one part");
  const { blobKey } = (await runtime.deps.metadata.find(upload.id))!;
  const kept = (await session(upload))!;
  expect((await complete(upload)).status).toBe(201);
  await runtime.deps.uploadSessions.save(kept, 3600);
  expect((await cancel(upload)).status).toBe(204);
  expect(await runtime.deps.blobRefs.find(blobKey!)).toMatchObject({ refCount: 2 });
  for (let i = 0; i < 3; i++) { vi.setSystemTime(Date.now() + DAY); await handleScheduled(runtime.deps); }
  expect(await runtime.deps.storage.head(upload.key)).toBeNull();
  expect(await file(upload)).toBe(BODY);
});

describe.each(["one part", "parts"] as const)("a report of an extraction without a job, for an upload in %s", (sentIn) => {
  const report = (id: string, body: object = { status: "failed", error: "stopped" }) =>
    call("POST", `/api/internal/jobs/${id}/status`, JSON.stringify(body), { Authorization: `Bearer ${"s".repeat(32)}` });
  const files = async ({ id }: Upload) => (await runtime.deps.storage.list(`assets/${id}/`)).keys;

  /** The bytes are in the store, and the write of the row failed. */
  async function arrived() {
    const upload = await uploaded("asset", sentIn);
    vi.spyOn(runtime.deps.writes, "createAsset").mockRejectedValueOnce(new Error("the database is out"));
    vi.spyOn(runtime.deps, "recordAs").mockReturnValue(runtime.deps);
    expect((await complete(upload)).status).toBe(500);
    expect(await files(upload)).toEqual([upload.key]);
    return upload;
  }

  test("has the files removed that came after the asset expired, although the session is still there", async () => {
    const { sessionId } = await call("POST", "/api/v1/assets/uploads", JSON.stringify({ filename: "x", size: 1, partCount: 2 }), {});
    const { upload } = await completed("asset", sentIn, { "X-Session-Id": sessionId! });
    expect((await report(upload.id)).status).toBe(200);
    vi.setSystemTime(Date.now() + 5 * HOUR);
    await handleScheduled(runtime.deps);
    expect((await call("GET", upload.address, undefined, upload.headers)).status).toBe(404);
    expect(await files(upload)).toEqual([]);

    await runtime.deps.storage.put(`assets/${upload.id}/files/late.txt`, new Blob(["x"]).stream(), "text/plain", 1);
    expect(await session(upload)).not.toBeNull();
    expect((await report(upload.id)).status).toBe(404);
    await handleScheduled(runtime.deps);
    expect(await files(upload)).toEqual([]);
  });

  test("leaves the bytes of an open upload alone", async () => {
    const upload = await arrived();
    expect((await report(upload.id)).status).toBe(404);
    expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);
    await handleScheduled(runtime.deps);
    expect((await complete(upload)).status).toBe(201);
    expect(await file(upload)).toBe(BODY);
  });

  test("leaves the bytes of an open upload alone when the ledger cannot be read", async () => {
    const upload = await arrived();
    const reading = vi.spyOn(runtime.deps.blobRefs, "find").mockRejectedValueOnce(new Error("the database is out"));
    expect((await report(upload.id)).status).toBe(500);
    expect(reading).toHaveBeenCalledOnce();
    expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);
    expect((await complete(upload)).status).toBe(201);
    expect(await file(upload)).toBe(BODY);
  });

  test("leaves the bytes of an open upload from before reservations alone", async () => {
    vi.spyOn(runtime.deps.blobRefs, "reserve").mockResolvedValueOnce();
    const upload = await uploaded("asset", sentIn);
    await store(upload.key);
    const { reserved: _, ...kept } = (await session(upload))!;
    await runtime.deps.uploadSessions.save(kept, 3600);
    expect((await report(upload.id)).status).toBe(404);
    expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);
    await handleScheduled(runtime.deps);
    expect((await complete(upload)).status).toBe(201);
    expect(await file(upload)).toBe(BODY);
  });

  test.each(["uploadSessions", "blobRefs", "metadata"] as const)("leaves the file alone when the upload is completed just before or after the read of %s", async (name) => {
    for (const when of ["before", "after"]) {
      const upload = await arrived();
      const reads = runtime.deps[name] as { find: (id: string) => Promise<unknown> };
      const find = reads.find.bind(reads);
      let landed = 0;
      const reading = vi.spyOn(reads, "find").mockImplementation(async (id) => {
        reading.mockRestore();
        const before = await find(id);
        landed = (await complete(upload)).status;
        return when === "before" ? find(id) : before;
      });
      expect((await report(upload.id)).status).toBe(404);
      reading.mockRestore();
      if (!landed) landed = (await complete(upload)).status;
      expect(landed).toBe(201);
      expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);
      await handleScheduled(runtime.deps);
      expect(await file(upload)).toBe(BODY);
    }
  });
});

describe.each(["one part", "parts"] as const)("an upload in %s from before reservations", (sentIn) => {
  async function old() {
    vi.spyOn(runtime.deps.blobRefs, "reserve").mockResolvedValueOnce();
    const upload = await uploaded("asset", sentIn);
    const { reserved: _, ...kept } = (await session(upload))!;
    await runtime.deps.uploadSessions.save(kept, 3600);
    expect(await runtime.deps.blobRefs.find(upload.key)).toBeNull();
    const failing = lose("fails");
    expect((await complete(upload)).status).toBe(201);
    failing.mockRestore();
    expect(await session(upload)).toEqual(kept);
    return upload;
  }

  test("is counted once, keeps its file when it is cancelled, and stays deleted", async () => {
    const upload = await old();
    expect((await complete(upload)).status).toBe(201);
    expect(await used()).toBe(BODY.length);

    const second = await old();
    expect((await cancel(second)).status).toBe(204);
    expect(await runtime.deps.blobRefs.find(second.key)).toBeNull();
    for (let i = 0; i < 3; i++) { vi.setSystemTime(Date.now() + DAY); await handleScheduled(runtime.deps); }
    expect(await file(second)).toBe(BODY);

    const third = await old();
    const kept = (await session(third))!;
    expect((await call("DELETE", third.address)).status).toBe(204);
    await Promise.all(left);
    await store(third.key);
    expect((await complete(third)).status).toBe(404);
    await runtime.deps.uploadSessions.save(kept, 3600);
    expect((await complete(third)).status).toBe(404);
    expect((await call("GET", third.address)).status).toBe(404);
    expect(await used()).toBe(2 * BODY.length);
  });
});
