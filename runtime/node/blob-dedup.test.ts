// Workspace-scoped deduplication (ADR-017 §4) end to end on the Node runtime: the real routes, SQLite
// ledger and the in-memory object store. Uploads here are demo uploads, so
// their scope is their anonymous session's (`_demo_{sessionId}`).
//
// The rule under test: deduplication is never visible to the uploader. Every
// upload sends its whole body; a session always gets upload URLs for its own
// key; a duplicate is noticed only after the bytes are confirmed, and then
// changes nothing but where the row's bytes are stored.
//
// Presigned sessions use a stand-in generator. A single PUT is simulated by writing the client's bytes at the URL's key; a
// multipart upload's completion writes `uploaded` at its key.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import type { PresignedUrlGenerator } from "../../core/asset/repository";
import type { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip } from "../../adapters/memory/zip";
import { EMPTY_SHA256 } from "../../core/asset/integrity";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { SINGLE_UPLOAD_EXPIRY_SECONDS } from "../../core/asset/usecase/create-upload-session";
import { sweepBlobs } from "../../core/blob/usecase";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { runCron } from "./cron";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const bytes = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

const URL_LIFETIME_MS = SINGLE_UPLOAD_EXPIRY_SECONDS * 1000;

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let presigned: PresignedUrlGenerator;
let sessionId: string;
let uploaded: string | Uint8Array<ArrayBuffer>;

const storage = () => runtime.deps.storage as MemoryFileStorage;
/** The one stored copy of `body` in the session's scope. */
async function blobKeyOf(body: Uint8Array | string): Promise<string> {
  const { keys } = await storage().list(`blobs/_demo_${sessionId}/${sha256(body)}/`);
  expect(keys).toHaveLength(1);
  return keys[0];
}

function fakePresigned(store: MemoryFileStorage): PresignedUrlGenerator {
  return {
    generatePutUrl: vi.fn(async (key: string) => ({ url: `https://store.example/${key}`, headers: {} })),
    createMultipartUpload: vi.fn(async () => "mp-1"),
    generateUploadPartUrl: vi.fn(async (key: string, _id: string, part: number) => `https://store.example/${key}?part=${part}`),
    completeMultipartUpload: vi.fn(async (key: string) => {
      await store.put(key, new Blob([uploaded]).stream(), "application/octet-stream", uploaded.length);
      store.setMultipartEtag(key, 2);
    }),
    abortMultipartUpload: vi.fn(async () => {}),
  };
}

async function call(method: string, path: string, body?: Uint8Array | object, headers: Record<string, string> = {}): Promise<Response> {
  const json = body !== undefined && !(body instanceof Uint8Array);
  return app.fetch(new Request(`http://localhost${path}`, {
    method,
    ...(body !== undefined && { body: json ? JSON.stringify(body) : body as BodyInit }),
    headers: {
      ...(json && { "Content-Type": "application/json" }),
      ...(sessionId && { "X-Session-Id": sessionId }),
      ...headers,
    },
  }));
}

function upload(path: string, body: Uint8Array, filename: string, headers: Record<string, string> = {}): Promise<Response> {
  return call("POST", path, body, {
    "Content-Type": "text/plain", "Content-Length": String(body.byteLength), "X-Filename": filename, ...headers,
  });
}

type UploadJson = { asset: Record<string, unknown> & { id: string }; url: string };

async function uploadDeclared(filename: string, body: Uint8Array): Promise<UploadJson> {
  const res = await upload("/api/v1/assets", body, filename, { "X-Content-SHA256": sha256(body) });
  expect(res.status).toBe(201);
  return (await res.json()) as UploadJson;
}

/** Everything in an upload response but identity and time. */
function comparable(json: UploadJson) {
  const { id: _id, createdAt: _c, expiresAt: _e, ...asset } = json.asset;
  return { keys: Object.keys(json).sort(), asset, path: new URL(json.url).pathname.split("/").slice(3).join("/") };
}

beforeEach(async () => {
  runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: "true" });
  presigned = fakePresigned(storage());
  runtime.deps.presignedUrls = presigned;
  app = createApp(runtime.deps);
  sessionId = "";
  uploaded = "";
  const seed = await upload("/api/v1/assets", bytes("seed"), "seed.txt");
  expect(seed.status).toBe(201);
  sessionId = seed.headers.get("X-Session-Id")!;
});

test("a gzip upload stored by its hash answers a Range by its original size, and sends the hash only with the stored bytes", async () => {
  const text = "decoded line\n".repeat(1000);
  const gzip = new Uint8Array(gzipSync(text));
  const headers = { "X-Content-SHA256": sha256(gzip), "Content-Encoding": "gzip", "X-Original-Size": String(text.length) };
  const paths: string[] = [];
  for (const name of ["a.txt", "b.txt"]) {
    const res = await upload("/api/v1/assets", gzip, name, headers);
    expect(res.status).toBe(201);
    paths.push(new URL(((await res.json()) as UploadJson).url).pathname);
  }
  await blobKeyOf(gzip);
  for (const path of paths) {
    const stored = await call("GET", path, undefined, { "Accept-Encoding": "gzip" });
    expect([stored.status, stored.headers.get("X-Content-SHA256")]).toEqual([200, sha256(gzip)]);
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(gzip);

    const part = await call("GET", path, undefined, { "Accept-Encoding": "gzip", Range: "bytes=-13" });
    expect([part.status, part.headers.get("Content-Range")]).toEqual([206, `bytes ${text.length - 13}-${text.length - 1}/${text.length}`]);
    expect([await part.text(), part.headers.get("X-Content-SHA256")]).toEqual(["decoded line\n", null]);

    const whole = await call("GET", path, undefined, { "Accept-Encoding": "gzip", Range: "bytes=0-1", "If-Range": stored.headers.get("ETag")! });
    expect([whole.status, whole.headers.get("X-Content-SHA256")]).toEqual([200, sha256(gzip)]);
  }
});

describe("direct uploads of bytes already stored", () => {
  test("the response is the same as for the first upload, and the bytes are stored once", async () => {
    const body = bytes("same content twice");
    const put = vi.spyOn(storage(), "put");
    const first = await uploadDeclared("a.txt", body);
    const second = await uploadDeclared("a.txt", body);

    expect(put).toHaveBeenCalledOnce();
    expect(comparable(second)).toEqual(comparable(first));
    expect(second.asset).toMatchObject({ integrity: "verified", sha256: sha256(body), size: body.byteLength });
    expect(await runtime.deps.blobRefs.find(await blobKeyOf(body))).toMatchObject({ refCount: 2 });
    expect(await (await call("GET", `/files/${second.asset.id}/a.txt`)).text()).toBe("same content twice");
  });

  test("a body that does not match the declaration is 422, as without deduplication", async () => {
    const body = bytes("genuine");
    await uploadDeclared("a.txt", body);
    const res = await upload("/api/v1/assets", bytes("forgery"), "a.txt", { "X-Content-SHA256": sha256(body) });
    expect(res.status).toBe(422);
  });

  test("Content-Length: 0 with the hash of stored bytes is 422 for an asset and for a version: there is no hash-only upload", async () => {
    const body = bytes("transfer me every time");
    const first = await uploadDeclared("data.txt", body);
    const find = vi.spyOn(runtime.deps.blobRefs, "findReusable");

    const viaHash = await upload("/api/v1/assets", new Uint8Array(0), "data.txt", { "X-Content-SHA256": sha256(body) });
    expect(viaHash.status).toBe(422);
    expect(await viaHash.json()).toMatchObject({ code: "checksum_mismatch" });
    const version = await upload(`/api/v1/assets/${first.asset.id}`, new Uint8Array(0), "data.txt", { "X-Content-SHA256": sha256(body) });
    expect(version.status).toBe(422);
    // The answer was decided without looking at what the scope holds.
    expect(find).not.toHaveBeenCalled();
    expect(await runtime.deps.blobRefs.find(await blobKeyOf(body))).toMatchObject({ refCount: 1 });
  });

  test("Content-Length: 0 naming bytes this workspace does not hold is 422, the natural answer for an empty body", async () => {
    const res = await upload("/api/v1/assets", new Uint8Array(0), "data.txt", { "X-Content-SHA256": sha256("never uploaded") });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { detail: string }).detail).toBe("Declared SHA-256 does not match the uploaded bytes; nothing was stored");
    expect((await storage().list("blobs/")).keys).toEqual([]);
  });

  test("Content-Length: 0 with the empty-string hash uploads an empty file", async () => {
    const res = await upload("/api/v1/assets", new Uint8Array(0), "empty.txt", { "X-Content-SHA256": EMPTY_SHA256 });
    expect(res.status).toBe(201);
    const { asset } = (await res.json()) as UploadJson;
    expect(asset).toMatchObject({ size: 0, sha256: EMPTY_SHA256, integrity: "verified" });
    const file = await call("GET", `/files/${asset.id}/empty.txt`);
    expect(file.status).toBe(200);
    expect(await file.text()).toBe("");
  });

  test("Content-Length: 0 without a hash is still refused", async () => {
    const res = await upload("/api/v1/assets", new Uint8Array(0), "data.txt");
    expect(res.status).toBe(400);
  });

  test("two uploads of the same bytes at once both succeed and keep their own copy; later ones share", async () => {
    const body = bytes("both at once");
    const [a, b] = await Promise.all([uploadDeclared("a.txt", body), uploadDeclared("a.txt", body)]);
    expect(comparable(b)).toEqual(comparable(a));
    for (const { asset } of [a, b]) expect(await (await call("GET", `/files/${asset.id}/a.txt`)).text()).toBe("both at once");
    const stored = async () => (await storage().list("blobs/")).keys.length;
    const before = await stored();
    await uploadDeclared("a.txt", body);
    expect(await stored()).toBe(before);
  });

  test("an upload makes the same store and ledger calls whether or not the scope holds its bytes", async () => {
    const calls = async (body: Uint8Array) => {
      const ledger = (["findReusable", "reserve"] as const).map((m) => vi.spyOn(runtime.deps.blobRefs, m));
      const store = (["put", "digest", "head", "get", "delete", "list"] as const).map((m) => vi.spyOn(storage(), m));
      await uploadDeclared("a.txt", body);
      // Hashing a body reaches no store; `put` and `head` are one round trip each.
      const [put, , head, ...rest] = store.map((s) => s.mock.calls.length);
      const counted = { roundTrips: put + head, rest, ledger: ledger.map((s) => s.mock.calls.length) };
      [...store, ...ledger].forEach((s) => s.mockRestore());
      return counted;
    };
    const fresh = await calls(bytes("counted once"));
    expect(await calls(bytes("counted once"))).toEqual(fresh);
  });

  test("a refused body costs the same round trips whether or not the scope holds the declared bytes", async () => {
    await uploadDeclared("held.txt", bytes("held bytes"));
    const store = ["put", "head", "get", "delete"] as const;
    const ledger = ["reserve", "findReusable", "find", "giveUp"] as const;
    const refused = async (declared: string, body: Uint8Array, length = body.byteLength) => {
      const spies = [
        ...store.map((m) => ({ name: "store", spy: vi.spyOn(storage(), m) })),
        ...ledger.map((m) => ({ name: m, spy: vi.spyOn(runtime.deps.blobRefs, m) })),
      ];
      const res = await upload("/api/v1/assets", body, "a.txt", { "X-Content-SHA256": sha256(declared), "Content-Length": String(length) });
      const calls = spies.flatMap(({ name, spy }) => spy.mock.invocationCallOrder.map((at) => ({ name, at })))
        .sort((a, b) => a.at - b.at).map(({ name }) => name);
      spies.forEach(({ spy }) => spy.mockRestore());
      return { status: res.status, body: (await res.text()).replaceAll(sha256(declared), "{declared}"), calls };
    };
    for (const [body, length] of [[bytes("x"), 1], [bytes("short"), 9], [bytes("too long"), 3]] as const) {
      const unknown = await refused("not held", body, length);
      expect(unknown.status).toBeGreaterThanOrEqual(400);
      expect(unknown.calls).toEqual(["reserve", "findReusable", "store", "giveUp"]);
      expect(await refused("held bytes", body, length)).toEqual(unknown);
    }
  });
});

type Session = Record<string, unknown> & { uploadId: string; url?: string; parts?: { partNumber: number; url: string }[] };

function createSession(filename: string, body: Uint8Array | string, partCount?: number): Promise<Response> {
  return call("POST", "/api/v1/assets/uploads", {
    filename, contentType: "text/plain", size: typeof body === "string" ? body.length : body.byteLength,
    ...(partCount && { partCount }), sha256: sha256(body), contentEncoding: "identity",
  });
}

/** The client's single PUT: its bytes land at the key the URL names (the store verifies the checksum). */
async function putAsClient(session: Session, body: Uint8Array<ArrayBuffer>): Promise<void> {
  const key = decodeURIComponent(new URL(session.url!).pathname.slice(1));
  await storage().put(key, new Blob([body]).stream(), "text/plain", body.byteLength, { sha256: sha256(body) });
}

/** Create, upload and complete a single-PUT session; returns the session and the completion. */
async function sessionUpload(filename: string, body: Uint8Array<ArrayBuffer>): Promise<{ session: Session; done: Response }> {
  const created = await createSession(filename, body);
  expect(created.status).toBe(201);
  const session = (await created.json()) as Session;
  await putAsClient(session, body);
  return { session, done: await call("POST", `/api/v1/assets/uploads/${session.uploadId}/complete`) };
}

/** A session response with identity and time removed, and its URL reduced to the shape of its key. */
function sessionShape(s: Session) {
  const { uploadId, expiresAt: _e, url, parts, ...rest } = s;
  const shape = (u: string) => new URL(u).pathname.replace(uploadId, "{id}");
  return { ...rest, keys: Object.keys(s).sort(), ...(url && { url: shape(url) }), ...(parts && { parts: parts.map((p) => shape(p.url)) }) };
}

describe("presigned sessions for bytes already stored", () => {
  test("a session gets real upload URLs for its own key, exactly as for bytes the scope does not hold", async () => {
    const body = bytes("already here, presigned");
    const fresh = (await (await createSession("data.txt", bytes("not stored anywhere"))).json()) as Session;
    const freshMulti = (await (await createSession("data.txt", bytes("not stored anywhere"), 3)).json()) as Session;
    await uploadDeclared("data.txt", body);

    const dup = (await (await createSession("data.txt", body)).json()) as Session;
    const dupMulti = (await (await createSession("data.txt", body, 3)).json()) as Session;
    expect(sessionShape(dup)).toEqual(sessionShape(fresh));
    expect(sessionShape(dupMulti)).toEqual(sessionShape(freshMulti));
    expect(dup.url).toContain(`/assets/${dup.uploadId}/data.txt`);
    expect(dupMulti.parts).toHaveLength(3);
    // Nothing about the blob was claimed or touched.
    expect(await runtime.deps.blobRefs.find(await blobKeyOf(body))).toMatchObject({ refCount: 1 });
  });

  test("completion confirmed by the store adopts the blob: same response, classic object retired until the grace sweep", async () => {
    const body = bytes("adopt me at completion");
    // Without anything to adopt: the scope has no blob of these bytes yet.
    const plain = await sessionUpload("data.txt", body);
    expect(plain.done.status).toBe(201);
    const plainJson = (await plain.done.json()) as UploadJson;
    expect(await runtime.deps.metadata.find(plainJson.asset.id)).not.toHaveProperty("blobKey");

    // A direct upload puts the bytes in the blob layer; the next session adopts them.
    await uploadDeclared("other.txt", body);
    const put = vi.spyOn(storage(), "put");
    const adopted = await sessionUpload("data.txt", body);
    expect(adopted.done.status).toBe(201);
    const adoptedJson = (await adopted.done.json()) as UploadJson;
    expect(comparable(adoptedJson)).toEqual(comparable(plainJson));
    expect(adoptedJson.asset).not.toHaveProperty("blobKey");
    expect(put).toHaveBeenCalledOnce(); // the client's own PUT, nothing more

    const id = adopted.session.uploadId;
    const classic = `assets/${id}/data.txt`;
    expect(await runtime.deps.metadata.find(id)).toMatchObject({ blobKey: await blobKeyOf(body), integrity: "verified" });
    expect(await runtime.deps.blobRefs.find(await blobKeyOf(body))).toMatchObject({ refCount: 2 });
    expect(await runtime.deps.blobRefs.find(classic)).toMatchObject({ state: "retired" });
    // Still there for a reader that resolved the classic key just before the switch.
    expect(await storage().head(classic)).not.toBeNull();
    expect(await (await call("GET", `/files/${id}/data.txt`)).text()).toBe("adopt me at completion");

    const deps = { blobRefs: runtime.deps.blobRefs, storage: storage(), cache: runtime.deps.cache };
    await sweepBlobs(deps, new SubrequestBudget(1000), Date.now() + URL_LIFETIME_MS + BLOB_GRACE_MS - 60_000);
    expect(await storage().head(classic)).not.toBeNull();
    await sweepBlobs(deps, new SubrequestBudget(1000), Date.now() + URL_LIFETIME_MS + BLOB_GRACE_MS + 60_000);
    expect(await storage().head(classic)).toBeNull();
    expect(await storage().head(await blobKeyOf(body))).not.toBeNull();
    expect(await (await call("GET", `/files/${id}/data.txt`)).text()).toBe("adopt me at completion");
  });

  test("a multipart upload is adopted when its verification matches, with the same jobs and verdict as one that is not", async () => {
    uploaded = "multipart, adopted after verification";
    const parts = { parts: [{ partNumber: 1, etag: '"e1"' }, { partNumber: 2, etag: '"e2"' }] };
    const run = async (filename: string) => {
      const session = (await (await createSession(filename, uploaded, 2)).json()) as Session;
      const done = await call("POST", `/api/v1/assets/uploads/${session.uploadId}/complete`, parts);
      expect(done.status).toBe(201);
      const json = (await done.json()) as UploadJson;
      expect(json.asset).toMatchObject({ integrity: "pending" });
      await runCron(runtime);
      // What `/api/v1/jobs` would list for the asset.
      const listed = (await (await call("GET", "/api/v1/jobs")).json()) as { jobs: { assetId: string; type: string; status: string }[] };
      const jobs = listed.jobs.filter((j) => j.assetId === session.uploadId).map((j) => ({ type: j.type, status: j.status }));
      return { id: session.uploadId, json, jobs };
    };

    const plain = await run("a.txt");
    await uploadDeclared("held.txt", bytes(uploaded));
    const adopted = await run("a.txt");

    expect(comparable(adopted.json)).toEqual(comparable(plain.json));
    expect(adopted.jobs).toEqual(plain.jobs);
    expect(adopted.jobs).toEqual([{ type: "integrity-verification", status: "completed" }]);
    const plainRow = (await runtime.deps.metadata.find(plain.id))!;
    const adoptedRow = (await runtime.deps.metadata.find(adopted.id))!;
    expect(plainRow).toMatchObject({ integrity: "verified" });
    expect(plainRow).not.toHaveProperty("blobKey");
    expect(adoptedRow).toMatchObject({ integrity: "verified", blobKey: await blobKeyOf(uploaded) });
    expect(await runtime.deps.blobRefs.find(`assets/${adopted.id}/a.txt`)).toMatchObject({ state: "retired" });
    expect(await (await call("GET", `/files/${adopted.id}/a.txt`)).text()).toBe(uploaded);
  });

  test("the entity tags of a multipart upload do not tell whether its bytes were already stored", async () => {
    const parts = { parts: [{ partNumber: 1, etag: '"e1"' }, { partNumber: 2, etag: '"e2"' }] };
    const run = async (filename: string, paths: string[]) => {
      const session = (await (await createSession(filename, uploaded, 2)).json()) as Session;
      expect((await call("POST", `/api/v1/assets/uploads/${session.uploadId}/complete`, parts)).status).toBe(201);
      const tags = async () => {
        const served = [];
        for (const path of paths) {
          const res = await call("GET", `/files/${session.uploadId}/${path}`);
          expect(res.status).toBe(200);
          served.push(res.headers.get("ETag"));
          await res.body?.cancel();
        }
        const listed = await (await call("GET", `/api/v1/assets/${session.uploadId}/files`)).text();
        return { served, listed: listed.trim().split("\n").map((line) => (JSON.parse(line) as { hash?: string }).hash) };
      };
      const before = await tags();
      await runCron(runtime);
      return { id: session.uploadId, before, after: await tags() };
    };

    uploaded = "a file in two parts";
    const file = await run("a.txt", ["a.txt"]);
    expect(file.before.listed).toEqual([undefined]);
    await uploadDeclared("held.txt", bytes(uploaded));
    const sameFile = await run("a.txt", ["a.txt"]);

    uploaded = new Uint8Array(writeZip([{ name: "page.txt", data: bytes("an entry") }]));
    const site = await run("site.zip", ["site.zip", "page.txt"]);
    await uploadDeclared("held.zip", uploaded);
    const sameSite = await run("site.zip", ["site.zip", "page.txt"]);

    for (const [plain, adopted] of [[file, sameFile], [site, sameSite]]) {
      expect(await runtime.deps.metadata.find(plain.id)).not.toHaveProperty("blobKey");
      expect(await runtime.deps.metadata.find(adopted.id)).toHaveProperty("blobKey");
      expect(plain.before.served[0]).toMatch(/^"[0-9a-f]{32}-2"$/);
      expect(plain.after).toEqual(plain.before);
      expect(adopted.before).toEqual(plain.before);
      expect(adopted.after).toEqual(plain.before);
    }
    const shown = (await (await call("GET", `/api/v1/assets/${sameFile.id}`)).json()) as object;
    expect(JSON.stringify(shown)).not.toContain("storeEtag");
  });

  test("two sessions in flight for the same bytes both upload and both complete; neither gets a 409", async () => {
    const body = bytes("two at once");
    const a = (await (await createSession("a.txt", body)).json()) as Session;
    const b = (await (await createSession("b.txt", body)).json()) as Session;
    // Meanwhile the bytes land in the blob layer through a direct upload.
    await uploadDeclared("c.txt", body);
    for (const s of [a, b]) {
      await putAsClient(s, body);
      expect((await call("POST", `/api/v1/assets/uploads/${s.uploadId}/complete`)).status).toBe(201);
      expect(await runtime.deps.metadata.find(s.uploadId)).toMatchObject({ blobKey: await blobKeyOf(body) });
    }
    expect(await runtime.deps.blobRefs.find(await blobKeyOf(body))).toMatchObject({ refCount: 3 });
  });

  test("a blob that stops qualifying before the completion's write: the row stays on its own key and is served", async () => {
    const body = bytes("raced at completion");
    const holder = await uploadDeclared("held.txt", body);
    const created = (await (await createSession("data.txt", body)).json()) as Session;
    await putAsClient(created, body);

    // The lookup finds the blob; then its last row is deleted and a sweep takes it.
    const find = runtime.deps.blobRefs.findReusable.bind(runtime.deps.blobRefs);
    vi.spyOn(runtime.deps.blobRefs, "findReusable").mockImplementationOnce(async (scope, sha) => {
      const found = await find(scope, sha);
      expect((await call("DELETE", `/api/v1/assets/${holder.asset.id}`)).status).toBe(204);
      expect(await runtime.deps.blobRefs.markDeleting([found!.key], Number.MAX_SAFE_INTEGER, Date.now())).toEqual([found!.key]);
      return found;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const done = await call("POST", `/api/v1/assets/uploads/${created.uploadId}/complete`);
    warn.mockRestore();

    expect(done.status).toBe(201);
    const row = await runtime.deps.metadata.find(created.uploadId);
    expect(row).toMatchObject({ integrity: "verified", sha256: sha256(body) });
    expect(row).not.toHaveProperty("blobKey");
    expect(await runtime.deps.blobRefs.find(`assets/${created.uploadId}/data.txt`)).toBeNull();
    expect(await (await call("GET", `/files/${created.uploadId}/data.txt`)).text()).toBe("raced at completion");
  });

  test("creating a session writes the ledger once, whether or not the scope holds the bytes", async () => {
    const body = bytes("held or not");
    const reserve = vi.spyOn(runtime.deps.blobRefs, "reserve");
    const lookup = vi.spyOn(runtime.deps.blobRefs, "findReusable");
    await createSession("a.txt", body);
    await uploadDeclared("held.txt", body);
    reserve.mockClear();
    lookup.mockClear();
    const dup = (await (await createSession("a.txt", body)).json()) as Session;
    expect(reserve.mock.calls.map(([object]) => object)).toEqual([{ key: `assets/${dup.uploadId}/a.txt`, rowId: dup.uploadId }]);
    expect(lookup).not.toHaveBeenCalled();
  });

  test("an undeclared session, which older releases could start, is never adopted", async () => {
    const body = bytes("undeclared but stored");
    await uploadDeclared("held.txt", body);
    const session = (await (await createSession("data.txt", body)).json()) as Session;
    const { sha256: _, blobScope: __, ...undeclared } = (await runtime.deps.uploadSessions.find(session.uploadId))!;
    await runtime.deps.uploadSessions.save(undeclared, 3600);
    await putAsClient(session, body);
    expect((await call("POST", `/api/v1/assets/uploads/${session.uploadId}/complete`)).status).toBe(201);
    expect(await runtime.deps.metadata.find(session.uploadId)).not.toHaveProperty("blobKey");
    expect(await runtime.deps.blobRefs.find(await blobKeyOf(body))).toMatchObject({ refCount: 1 });
  });
});
