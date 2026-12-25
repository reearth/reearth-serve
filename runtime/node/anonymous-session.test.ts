// Who owns an anonymous upload, and which requests write a session (ADR-002),
// through the real routes and SQLite stores.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { createApp } from "../../core/app";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const BODY = "owned by the session that sent it";
const SESSION = /^[0-9a-f]{16}$/;
const NEVER_ISSUED = "1234567890abcdef";
const FILE = { "Content-Type": "text/plain", "Content-Length": String(BODY.length), "X-Filename": "f.txt" };

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
const written = () => vi.mocked(runtime.deps.sessions.save).mock.calls.map(([session]) => session.id);

function start(env: Record<string, string> = { ANONYMOUS_UPLOAD_ENABLED: "true" }) {
  runtime = buildNodeRuntime({ BLOB_STORAGE_ENABLED: "true", ...env });
  vi.spyOn(runtime.deps.sessions, "save");
  runtime.deps.presignedUrls = {
    generatePutUrl: async (key) => ({ url: `https://store.example/${key}`, headers: {} }),
    createMultipartUpload: async () => "mp-1",
    generateUploadPartUrl: async (key) => `https://store.example/${key}`,
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
  };
  app = createApp(runtime.deps);
}

beforeEach(() => start());

const call = (method: string, path: string, session?: string | null, body?: BodyInit, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`http://localhost${path}`, { method, body, headers: { ...headers, ...(session && { "X-Session-Id": session }) } }));

async function upload(session?: string, headers: Record<string, string> = {}, path = "/api/v1/assets") {
  const res = await call("POST", path, session, BODY, { ...FILE, ...headers });
  expect(res.status).toBe(201);
  const { asset } = (await res.json()) as { asset: { id: string } };
  return { id: asset.id, issued: res.headers.get("X-Session-Id") };
}

async function listed(session?: string | null): Promise<string[]> {
  const res = await call("GET", "/api/v1/assets", session);
  expect(res.status).toBe(200);
  return ((await res.json()) as { assets: { id: string }[] }).assets.map((a) => a.id);
}

/** Only `owner` may see, change or delete the asset. The delete comes last, so it also proves the asset was still there. */
async function expectOwnedBy(owner: string, id: string) {
  const stranger = (await upload()).issued;
  for (const other of [undefined, NEVER_ISSUED, stranger]) {
    expect(await listed(other)).not.toContain(id);
    expect((await call("GET", `/api/v1/assets/${id}`, other)).status).toBe(404);
    expect((await call("GET", `/api/v1/assets/${id}/files`, other)).status).toBe(404);
    expect((await call("PATCH", `/api/v1/assets/${id}`, other, JSON.stringify({ description: "x" }), { "Content-Type": "application/json" })).status).toBe(404);
    expect((await call("POST", `/api/v1/assets/${id}`, other, BODY, FILE)).status).toBe(404);
    expect((await call("POST", `/api/v1/assets/${id}/extract`, other)).status).toBe(404);
    expect((await call("DELETE", `/api/v1/assets/${id}`, other)).status).toBe(404);
  }
  expect(await listed(owner)).toContain(id);
  expect((await call("GET", `/api/v1/assets/${id}`, owner)).status).toBe(200);
  expect((await call("DELETE", `/api/v1/assets/${id}`, owner)).status).toBe(204);
}

describe("an anonymous upload", () => {
  test.each([["no session", undefined], ["a session the server never issued", NEVER_ISSUED]])("with %s gets a new one, which owns the asset", async (_, sent) => {
    const { id, issued } = await upload(sent);
    expect(issued).toMatch(SESSION);
    expect(issued).not.toBe(sent);
    expect(written()).toEqual([issued]);
    expect((await runtime.deps.metadata.find(id))?.sessionId).toBe(issued);
    await expectOwnedBy(issued!, id);
  });

  test("with its session keeps it, for later uploads and new versions", async () => {
    const first = await upload();
    const second = await upload(first.issued!);
    const version = await call("POST", `/api/v1/assets/${first.id}`, first.issued, BODY, FILE);
    expect(version.status).toBe(201);
    expect(second.issued).toBeNull();
    expect(written()).toEqual([first.issued]);
    expect((await listed(first.issued)).sort()).toEqual([first.id, second.id].sort());
  });

  test("stored by hash stays in its own session's scope", async () => {
    const declared = { "X-Content-SHA256": createHash("sha256").update(BODY).digest("hex") };
    const [a, b] = [await upload(undefined, declared), await upload(undefined, declared)];
    const [first, second] = await Promise.all([a, b].map(({ id }) => runtime.deps.metadata.find(id)));
    expect(first?.blobKey).toContain(`_demo_${a.issued}`);
    expect(second?.blobKey).toContain(`_demo_${b.issued}`);
  });

  test("sent directly to the store is completed only by the session that started it", async () => {
    const created = await call("POST", "/api/v1/assets/uploads", undefined, JSON.stringify({ filename: "f.txt", contentType: "text/plain", size: BODY.length, contentEncoding: "identity", sha256: createHash("sha256").update(BODY).digest("hex") }), { "Content-Type": "application/json" });
    expect(created.status).toBe(201);
    const owner = created.headers.get("X-Session-Id")!;
    expect(owner).toMatch(SESSION);
    const { uploadId } = (await created.json()) as { uploadId: string };
    await runtime.deps.storage.put(`assets/${uploadId}/f.txt`, new Blob([BODY]).stream(), "text/plain", BODY.length);
    const complete = (session?: string | null) => call("POST", `/api/v1/assets/uploads/${uploadId}/complete`, session);
    for (const other of [undefined, NEVER_ISSUED, (await upload()).issued]) expect((await complete(other)).status).toBe(404);
    const before = written().length;
    const done = await complete(owner);
    expect(done.status).toBe(201);
    expect(done.headers.get("X-Session-Id")).toBeNull();
    expect(written()).toHaveLength(before);
    await expectOwnedBy(owner, uploadId);
  });
});

describe("the session of an upload", () => {
  test("outlives the longest direct upload", async () => {
    await upload();
    const [[session, ttlSeconds]] = vi.mocked(runtime.deps.sessions.save).mock.calls;
    expect(ttlSeconds).toBe(7 * 24 * 60 * 60);
    expect(session.expiresAt - session.createdAt).toBe(ttlSeconds * 1000);
  });

  test("is stored before the file, so no file has an owner that does not exist", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runtime.deps.sessions.save).mockRejectedValue(new Error("the store is down"));
    const put = vi.spyOn(runtime.deps.storage, "put");
    const direct = await call("POST", "/api/v1/assets", undefined, BODY, FILE);
    const presigned = await call("POST", "/api/v1/assets/uploads", undefined, JSON.stringify({ filename: "f.txt", size: 1, contentType: "text/plain", sha256: "a".repeat(64) }), { "Content-Type": "application/json" });
    expect([direct.status, presigned.status]).toEqual([500, 500]);
    expect([direct, presigned].map((res) => res.headers.get("X-Session-Id"))).toEqual([null, null]);
    expect(put).not.toHaveBeenCalled();
  });

  test("is returned with a refusal that comes after it, so a retry can use it", async () => {
    const refused = await call("POST", "/api/v1/assets", undefined, BODY, { ...FILE, "X-Content-SHA256": "0".repeat(64) });
    expect(refused.status).toBe(422);
    expect(refused.headers.get("X-Session-Id")).toBe(written()[0]);
  });
});

describe("no session is written", () => {
  const JSON_BODY = { "Content-Type": "application/json" };

  test.each<[string, string, string, BodyInit?, Record<string, string>?]>([
    ["the health check", "GET", "/api/v1/health"],
    ["a list of assets", "GET", "/api/v1/assets"],
    ["a list of jobs", "GET", "/api/v1/jobs"],
    ["an unknown asset", "GET", "/api/v1/assets/0000000000000000"],
    ["a delete of an unknown asset", "DELETE", "/api/v1/assets/0000000000000000"],
    ["an unknown route", "GET", "/api/v1/nothing"],
    ["the caller's account", "GET", "/api/v1/me"],
    ["an upload without its headers", "POST", "/api/v1/assets"],
    ["a direct upload with a bad body", "POST", "/api/v1/assets/uploads", "{}", JSON_BODY],
    ["a direct upload without its hash", "POST", "/api/v1/assets/uploads", JSON.stringify({ filename: "f.txt", size: 1, contentType: "text/plain" }), JSON_BODY],
    ["a completion of an unknown upload", "POST", "/api/v1/assets/uploads/0000000000000000/complete"],
    ["a new version of an unknown asset", "POST", "/api/v1/assets/0000000000000000", BODY, FILE],
    ["an extraction of an unknown asset", "POST", "/api/v1/assets/0000000000000000/extract"],
  ])("by %s", async (_, method, path, body, headers) => {
    for (const session of [undefined, NEVER_ISSUED]) {
      const res = await call(method, path, session, body, headers);
      expect(res.headers.get("X-Session-Id")).toBeNull();
    }
    expect(written()).toEqual([]);
  });

  test("by an upload while anonymous uploads are off", async () => {
    start({ ANONYMOUS_UPLOAD_ENABLED: "false" });
    const direct = await call("POST", "/api/v1/assets", undefined, BODY, { "Content-Length": String(BODY.length), "X-Filename": "f.txt" });
    const presigned = await call("POST", "/api/v1/assets/uploads", undefined, JSON.stringify({ filename: "f.txt", size: 1 }), JSON_BODY);
    expect([direct.status, presigned.status]).toEqual([401, 401]);
    expect(written()).toEqual([]);
  });

  test("by the health check, which reads none either and ignores credentials", async () => {
    const find = vi.spyOn(runtime.deps.sessions, "find");
    const res = await call("GET", "/api/v1/health", "not a session", undefined, { Authorization: "Bearer nonsense" });
    expect(res.status).toBe(200);
    expect(find).not.toHaveBeenCalled();
  });
});
