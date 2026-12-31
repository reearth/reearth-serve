// Who may complete an upload, with what, and when.
//
// Completing it again must not bring its asset back after a delete. The
// new row would have none of the settings the old one had, so a restricted
// file would be public. Two ways lead there: a session that is still readable
// after it was used, and a completion that overlaps the delete.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import type { z } from "zod";
import { siteFixture, token } from "../../adapters/memory/site-fixture";
import { errorXml, fakeStore } from "../../adapters/s3/fake-store";
import { S3PresignedUrlGenerator } from "../../adapters/s3/presigned";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { storageKey, versionStorageKey } from "../../core/asset/usecase/shared";
import { expectProblem } from "../../core/errors.testing";
import { createApp } from "../../core/app";
import type { AssetUploadResult } from "../../shared/api";
import {
  assetListResponseSchema, assetResponseSchema, completedUploadResponseSchema, uploadResultResponseSchema,
  versionListResponseSchema, versionResponseSchema, versionUploadResultResponseSchema,
} from "../../shared/openapi";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const BODY = "the client's bytes";

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let caller: string;

async function start(blobStorage: string) {
  runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", ORIGINAL_VERSIONS: "on", BLOB_STORAGE_ENABLED: blobStorage });
  runtime.deps.presignedUrls = {
    generatePutUrl: async (key) => ({ url: `https://store.example/${key}`, headers: {} }),
    createMultipartUpload: async () => "mp-1",
    generateUploadPartUrl: async (key, _id, part) => `https://store.example/${key}?part=${part}`,
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
  };
  app = createApp(runtime.deps);
  caller = "";
}

async function call(method: string, path: string, body?: object): Promise<Response> {
  const res = await app.fetch(new Request(`http://localhost${path}`, {
    method,
    ...(body && { body: JSON.stringify(body) }),
    headers: { ...(body && { "Content-Type": "application/json" }), ...(caller && { "X-Session-Id": caller }) },
  }));
  caller ||= res.headers.get("X-Session-Id") ?? "";
  return res;
}

const put = (id: string) =>
  runtime.deps.storage.put(`assets/${id}/f.txt`, new Blob([BODY]).stream(), "text/plain", BODY.length);
const complete = (id: string) => call("POST", `/api/v1/assets/uploads/${id}/complete`);
const publicRead = async (id: string) => (await app.fetch(new Request(`http://localhost/files/${id}/f.txt`))).status;

async function openSession(partCount?: number, assetId?: string): Promise<string> {
  const res = await call("POST", assetId ? `/api/v1/assets/${assetId}/uploads` : "/api/v1/assets/uploads", {
    filename: "f.txt", contentType: "text/plain", size: BODY.length, contentEncoding: "identity", ...(partCount && { partCount }),
    sha256: createHash("sha256").update(BODY).digest("hex"),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { uploadId: string }).uploadId;
}

test.each(["a\u2028b.txt", "a\u2029b.txt"])("upload sessions return working asset and version URLs for %j", async (filename) => {
  await start("false");
  let id = "";
  for (const body of ["first", "next"]) {
    const path = id ? `/api/v1/assets/${id}/uploads` : "/api/v1/assets/uploads";
    const opened = await call("POST", path, {
      filename, size: body.length, contentType: "text/plain", sha256: createHash("sha256").update(body).digest("hex"),
    });
    expect(opened.status).toBe(201);
    const { uploadId } = await opened.json() as { uploadId: string };
    const key = id ? versionStorageKey(id, uploadId, filename) : storageKey(uploadId, filename);
    await runtime.deps.storage.put(key, new Blob([body]).stream(), "text/plain", body.length);
    id ||= uploadId;
    const result = await complete(uploadId);
    expect(result.status).toBe(201);
    const { url } = await result.json() as { url: string };
    expect(new URL(url).pathname).toBe(`/files/${id}/${encodeURIComponent(filename)}`);
    expect(await (await app.request(url)).text()).toBe(body);
    expect((await app.request(url, { method: "HEAD" })).status).toBe(200);
    expect((await app.request(url, { method: "OPTIONS" })).status).toBe(204);
  }
});

/** An uploaded file whose session stays readable after it was used. */
async function uploaded(kind: "with" | "without"): Promise<string> {
  const { blobRefs, uploadSessions } = runtime.deps;
  // The release before reservations wrote no ledger row and no mark on the session.
  if (kind === "without") vi.spyOn(blobRefs, "reserve").mockResolvedValueOnce();
  const id = await openSession();
  const { reserved, ...session } = (await uploadSessions.find(id))!;
  expect(reserved).toBe(true);
  expect(await blobRefs.find(`assets/${id}/f.txt`)).toEqual(kind === "with" ? expect.objectContaining({ state: "uploading" }) : null);
  vi.spyOn(uploadSessions, "find").mockResolvedValue(kind === "with" ? { ...session, reserved } : session);
  await put(id);
  return id;
}

async function restrictAndDelete(id: string) {
  await runtime.deps.metadata.setProtection(id, { access: "restricted" });
  expect(await publicRead(id)).toBe(401);
  expect((await call("DELETE", `/api/v1/assets/${id}`)).status).toBe(204);
}

async function expectStillDeleted(id: string) {
  expect(await runtime.deps.metadata.find(id)).toBeNull();
  expect(await publicRead(id)).toBe(404);
}

describe.each(["true", "false"])("BLOB_STORAGE_ENABLED=%s", (blobStorage) => {
  beforeEach(() => start(blobStorage));

  describe.each(["with", "without"] as const)("a session %s a reservation", (kind) => {
    test("completed again after the asset was deleted", async () => {
      const id = await uploaded(kind);
      expect((await complete(id)).status).toBe(201);
      await restrictAndDelete(id);
      await put(id);
      expect((await complete(id)).status).toBe(404);
      await expectStillDeleted(id);
    });

    test("completed after it was cancelled", async () => {
      const id = await uploaded(kind);
      expect((await call("DELETE", `/api/v1/assets/uploads/${id}`)).status).toBe(204);
      expect((await complete(id)).status).toBe(404);
      await expectStillDeleted(id);
    });

    test("completed twice at once, the asset deleted before the slower write", async () => {
      const id = await uploaded(kind);
      const { writes } = runtime.deps;
      const createAsset = writes.createAsset.bind(writes);
      let first = true;
      writes.createAsset = async (input) => {
        if (first) {
          first = false;
          expect((await complete(id)).status).toBe(201);
          await restrictAndDelete(id);
          await put(id);
        }
        return createAsset(input);
      };
      expect((await complete(id)).status).toBe(404);
      await expectStillDeleted(id);
    });
  });
});

describe("the body of a completion", () => {
  beforeEach(() => start("false"));

  const send = (id: string, body: string) => app.fetch(new Request(`http://localhost/api/v1/assets/uploads/${id}/complete`, {
    method: "POST", body, headers: { "Content-Type": "application/json", "X-Session-Id": caller },
  }));

  test.each(["asset", "version"])("a repeated %s completion validates JSON with or without a session", async (kind) => {
    const parent = kind === "version" ? await openSession() : undefined;
    if (parent) {
      await put(parent);
      expect((await complete(parent)).status).toBe(201);
    }
    const id = await openSession(2, parent);
    const { uploadSessions, storage, presignedUrls } = runtime.deps;
    const session = await uploadSessions.find(id);
    const key = parent ? versionStorageKey(parent, id, "f.txt") : `assets/${id}/f.txt`;
    const assemble = vi.spyOn(presignedUrls!, "completeMultipartUpload").mockImplementation(async () => {
      await storage.put(key, new Blob([BODY]).stream(), "text/plain", BODY.length);
    });
    const parts = (etag: string) => JSON.stringify({ parts: [{ partNumber: 1, etag }, { partNumber: 2, etag: "b" }] });
    const first = await send(id, parts("a"));
    expect(first.status).toBe(201);
    const result = await first.json() as object;
    expect(await uploadSessions.find(id)).toBeNull();
    const owner = caller;
    caller = "";
    await openSession();
    const stranger = caller;
    for (const stored of [false, true]) {
      if (stored) await uploadSessions.save(session!, 60);
      caller = stranger;
      expect(await missing(await send(id, '{"extra":1}'))).toEqual(await missing(await send("0".repeat(16), '{"extra":1}')));
      caller = owner;
      await expectProblem(await send(id, '{"extra":1}'), 400, "invalid_request", "extra");
      await expectProblem(await send(id, "{"), 400, "invalid_json");
      const repeat = await send(id, parts("different"));
      expect(repeat.status).toBe(201);
      expect(await repeat.json()).toMatchObject(result);
    }
    expect(assemble).toHaveBeenCalledOnce();
  });

  test("a long list of invalid upload parts returns the first 20 field errors", async () => {
    const id = await openSession(2);
    const res = await send(id, JSON.stringify({ parts: Array(10000).fill(null) }));
    expect(res.status).toBe(400);
    const bytes = await res.arrayBuffer();
    const body = JSON.parse(new TextDecoder().decode(bytes));
    expect(body.code).toBe("invalid_request");
    expect(body.errors).toHaveLength(20);
    expect(body.errors.map((e: { field: string }) => e.field)).toEqual(Array.from({ length: 20 }, (_, i) => `parts.${i}`));
    expect(bytes.byteLength).toBeLessThan(4096);
  });

  test.each([
    ["no JSON", "{", null], ["nothing", "", null], ["null", "null", ""], ["a list", "[]", ""],
    ["parts that are no list", '{"parts":"abc"}', "parts"], ["an empty part", '{"parts":[null]}', "parts.0"],
    ["a part number that S3 does not have", '{"parts":[{"partNumber":0,"etag":"e"}]}', "parts.0.partNumber"],
    ["a tag that is no text", '{"parts":[{"partNumber":1,"etag":2}]}', "parts.0.etag"],
    ["a part number that is text", '{"parts":[{"partNumber":"1</PartNumber><x>","etag":"e"}]}', "parts.0.partNumber"],
  ])("%s is refused before the store is asked, and the upload can still be completed", async (_name, body, field) => {
    const id = await openSession(2);
    const finish = vi.spyOn(runtime.deps.presignedUrls!, "completeMultipartUpload").mockImplementation(async () => { await put(id); });
    const refused = await send(id, body);
    expect(refused.status).toBe(400);
    const reason = await refused.json();
    if (field === null) expect(reason).toMatchObject({ code: "invalid_json" });
    else expect(reason).toMatchObject({ code: "invalid_request", errors: [expect.objectContaining({ field })] });
    expect(finish).not.toHaveBeenCalled();
    expect((await send(id, '{"parts":[{"partNumber":1,"etag":"a"},{"partNumber":2,"etag":"b"}]}')).status).toBe(201);
  });

  test.each(["{}", '{"parts":[]}', '{"parts":null}'])("%s completes an upload without parts", async (body) => {
    const id = await openSession();
    await put(id);
    expect((await send(id, body)).status).toBe(201);
  });
});

describe("the caller of a completion", () => {
  test("a logged-in one, or another anonymous session, cannot complete an anonymous upload", async () => {
    await start("false");
    app = createApp({ ...runtime.deps, auth: (await siteFixture()).deps.auth });
    const id = await openSession();
    await put(id);
    const as = (headers: Record<string, string>) =>
      app.fetch(new Request(`http://localhost/api/v1/assets/uploads/${id}/complete`, { method: "POST", headers }));
    const loggedIn = { Authorization: `Bearer ${await token()}` };
    expect((await app.fetch(new Request("http://localhost/api/v1/projects", { headers: loggedIn }))).status).toBe(200);
    expect((await as(loggedIn)).status).toBe(404);
    expect((await as({})).status).toBe(404);
    expect(await runtime.deps.metadata.find(id)).toBeNull();
    expect((await as({ "X-Session-Id": caller })).status).toBe(201);
  });
});

async function missing(res: Response) {
  expect(res.status).toBe(404);
  return { headers: [...res.headers], bytes: new Uint8Array(await res.arrayBuffer()) };
}

describe("repeating a completed upload", () => {
  beforeEach(async () => {
    await start("true");
    app = createApp({ ...runtime.deps, siteHostSuffix: ".example.test" });
  });

  test("one asset lookup on completion, then one after a version miss, with no further writes", async () => {
    const id = await openSession();
    await put(id);
    const { metadata, versions, writes, uploadSessions } = runtime.deps;
    const assets = vi.spyOn(metadata, "find");
    const version = vi.spyOn(versions, "find");
    const write = vi.spyOn(writes, "createAsset");
    const remove = vi.spyOn(uploadSessions, "delete");
    const first = await complete(id);
    expect(first.status).toBe(201);
    expect([assets.mock.calls.length, version.mock.calls.length]).toEqual([1, 0]);
    const reply = await first.json() as AssetUploadResult;
    expect(reply).toEqual({ asset: expect.any(Object), url: expect.any(String) });
    const repeat = await complete(id);
    expect([assets.mock.calls.length, version.mock.calls.length]).toEqual([2, 1]);
    expect(repeat.status).toBe(201);
    const replay = await repeat.json() as { asset: object };
    expect(replay).toMatchObject(reply);
    expect(replay.asset).toMatchObject({ access: "public", spa: false });
    expect(await (await call("GET", `/api/v1/assets/${id}`)).json()).toMatchObject({ asset: replay.asset });
    expect(write).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();

    app = createApp({ ...runtime.deps, anonymousUploadEnabled: false });
    expect(await missing(await complete(id))).toEqual(await missing(await complete("0".repeat(16))));
  });

  test("a different anonymous session and a deleted asset look like a missing session", async () => {
    const id = await openSession();
    await put(id);
    expect((await complete(id)).status).toBe(201);
    const owner = caller;
    caller = "";
    await openSession();
    expect(await missing(await complete(id))).toEqual(await missing(await complete("0".repeat(16))));
    caller = owner;
    await restrictAndDelete(id);
    expect(await missing(await complete(id))).toEqual(await missing(await complete("0".repeat(16))));
  });

  test("a direct upload ID gives its owner the asset, and the URL follows the surviving version", async () => {
    const upload = async (path: string, body: string, filename: string) => {
      const response = await app.fetch(new Request(`http://localhost/api/v1/assets${path}`, {
        method: "POST", body, headers: {
          "X-Filename": filename, "Content-Length": String(body.length), ...(caller && { "X-Session-Id": caller }),
        },
      }));
      expect(response.status).toBe(201);
      caller ||= response.headers.get("X-Session-Id") ?? "";
      return response.json() as Promise<{ asset: { id: string } }>;
    };
    const { asset } = await upload("", "first", "first.txt");
    const id = asset.id;
    const original = (await runtime.deps.versions.findByAssetAndNumber(id, 0))!;
    expect((await complete(original.id)).status).toBe(404);
    expect((await complete(id)).status).toBe(201);
    await upload(`/${id}`, "second", "second.txt");
    expect((await call("DELETE", `/api/v1/assets/${id}/versions/${original.id}`)).status).toBe(204);
    const get = await call("GET", `/api/v1/assets/${id}`);
    expect(get.status).toBe(200);
    const result = await complete(id);
    expect(result.status).toBe(201);
    const reply = await result.json() as { asset: object; url: string };
    expect(await get.json()).toMatchObject({ asset: reply.asset });
    expect(reply.url).toContain("/first.txt");
    expect(await (await call("GET", new URL(reply.url).pathname)).text()).toBe("second");
  });

  test("two simultaneous completions return one asset and one expiry", async () => {
    const id = await openSession();
    await put(id);
    const { writes } = runtime.deps;
    const write = writes.createAsset.bind(writes);
    let faster: Response | undefined;
    vi.spyOn(writes, "createAsset").mockImplementationOnce(async (input) => {
      faster = await complete(id);
      return write(input);
    });
    const slower = await complete(id);
    expect([faster?.status, slower.status]).toEqual([201, 201]);
    expect(await slower.json()).toMatchObject(await faster!.json() as AssetUploadResult);
  });
});

describe("project upload results", () => {
  const request = async (user: string, path: string, method = "POST", body?: object) =>
    app.fetch(new Request(`http://localhost/api/v1/assets/${path}`, {
      method, headers: {
        ...(user && { Authorization: `Bearer ${await token(user)}` }), "X-Project-Id": "p1",
        ...(body && { "Content-Type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    }));
  const finish = (user: string, id: string) => request(user, `uploads/${id}/complete`);
  const unknown = "0".repeat(16);
  let id: string;

  beforeEach(async () => {
    await start("false");
    const { deps, members } = await siteFixture();
    for (const role of ["owner", "admin", "editor", "viewer"] as const) {
      await members.save({ workspaceId: "ws1", userId: role, role, createdAt: 0, updatedAt: 0 });
    }
    const { scope } = await deps.tenancy.enter(null);
    vi.spyOn(scope.authorizer, "check").mockImplementation(async ({ principal, action }) =>
      principal.id !== "editor" || action !== "read_asset");
    await runtime.deps.projects.save((await deps.projects.find("p1"))!);
    app = createApp({ ...runtime.deps, auth: deps.auth, tenancy: deps.tenancy, signingSecret: deps.signingSecret, siteHostSuffix: ".example.test" });
    const opened = await request("u1", "uploads", "POST", {
      filename: "my file.tar", size: BODY.length, contentEncoding: "identity",
      sha256: createHash("sha256").update(BODY).digest("hex"),
    });
    expect(opened.status).toBe(201);
    id = (await opened.json() as { uploadId: string }).uploadId;
    await runtime.deps.storage.put(`assets/${id}/my file.tar`, new Blob([BODY]).stream(), "application/x-tar", BODY.length);
  });

  test("another member with both permissions gets the same archive and URLs", async () => {
    const { uploadSessions } = runtime.deps;
    const session = await uploadSessions.find(id);
    const projects = vi.spyOn(runtime.deps.projects, "find");
    const queue = vi.spyOn(runtime.deps.extractionQueue!, "send");
    const first = await finish("editor", id);
    expect(projects).toHaveBeenCalledTimes(1);
    expect(first.status).toBe(201);
    const reply = await checked(first, completedUploadResponseSchema);
    expect(reply).not.toHaveProperty("asset.expiresAt");
    expect(reply).toMatchObject({ siteUrl: expect.stringContaining(id), url: expect.stringContaining("my%20file.tar") });
    const repeat = await finish("u1", id);
    expect(repeat.status).toBe(201);
    expect(await checked(repeat, completedUploadResponseSchema)).toStrictEqual(reply);
    expect(projects).toHaveBeenCalledTimes(3);
    vi.spyOn(uploadSessions, "find").mockResolvedValueOnce(session);
    const stale = await finish("u1", id);
    expect(stale.status).toBe(201);
    expect(await stale.json()).toMatchObject({ siteUrl: reply.siteUrl });
    expect(queue).toHaveBeenCalledOnce();
    expect(await runtime.deps.storageUsage.get("project:p1")).toMatchObject({ assetCount: 1, totalSize: BODY.length });
    for (const user of ["viewer", "outside", ""]) {
      expect(await missing(await finish(user, id))).toEqual(await missing(await finish(user, unknown)));
    }
  });

  test("a protected archive keeps its SPA setting in lists, detail and repeated completion", async () => {
    const initial = await checked(await finish("u1", id), completedUploadResponseSchema);
    expect(initial).toMatchObject({ asset: { id, access: "public", spa: false } });
    const settings = { access: "password", spa: true };
    const patch = await request("u1", id, "PATCH", { ...settings, password: "test-site-only" });
    const { asset } = await checked(patch, assetResponseSchema);
    expect(asset).toMatchObject({ id, projectId: "p1", ...settings });
    expect(await checked(await request("u1", id, "GET"), assetResponseSchema)).toEqual({ asset });
    const list = await app.request("/api/v1/assets?projectId=p1", { headers: { Authorization: `Bearer ${await token("u1")}` } });
    expect(await checked(list, assetListResponseSchema)).toMatchObject({ assets: [{ id, ...settings }] });
    expect(await checked(await finish("u1", id), completedUploadResponseSchema)).toMatchObject({ asset: { id, ...settings } });
  });

  test("workspace asset lists omit storage keys and ledger fields", async () => {
    await runtime.deps.metadata.save({
      id: "stored", projectId: "p1", filename: "f.txt", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 0,
      blobKey: "blobs/ws1/stored", storeEtag: "tag",
    }, 0);
    const list = await app.request("/api/v1/assets?workspaceId=ws1", { headers: { Authorization: `Bearer ${await token("u1")}` } });
    const { assets } = await checked(list, assetListResponseSchema);
    expect(assets).toMatchObject([{ id: "stored", projectId: "p1" }]);
    expect(assets[0]).not.toHaveProperty("blobKey");
    expect(assets[0]).not.toHaveProperty("storeEtag");
  });

  test("a readable session validates parts before looking up its completed asset", async () => {
    const { uploadSessions } = runtime.deps;
    const session = await uploadSessions.find(id);
    expect((await finish("u1", id)).status).toBe(201);
    vi.spyOn(uploadSessions, "find").mockResolvedValueOnce(session);
    const result = await request("editor", `uploads/${id}/complete`, "POST", { parts: [null] });
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({ code: "invalid_request" });
  });

  test.each(["gone", "readable", "concurrent"])("creation alone cannot read a restricted result, session %s", async (state) => {
    const { metadata, uploadSessions, storage } = runtime.deps;
    const session = await uploadSessions.find(id);
    async function restrict() {
      expect((await finish("u1", id)).status).toBe(201);
      await metadata.setProtection(id, { access: "restricted" });
      expect((await request("editor", id, "GET")).status).toBe(404);
    }
    if (state === "concurrent") {
      const head = storage.head.bind(storage);
      vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
        await restrict();
        return head(key);
      });
    } else {
      await restrict();
      if (state === "readable") vi.spyOn(uploadSessions, "find").mockResolvedValueOnce(session);
    }
    expect(await missing(await finish("editor", id))).toEqual(await missing(await finish("editor", unknown)));
  });

  describe("for a new version", () => {
    let versionId: string;

    beforeEach(async () => {
      expect((await finish("u1", id)).status).toBe(201);
      const opened = await request("editor", `${id}/uploads`, "POST", {
        filename: "next.tar", size: BODY.length, contentEncoding: "identity",
        sha256: createHash("sha256").update(BODY).digest("hex"),
      });
      expect(opened.status).toBe(201);
      versionId = (await opened.json() as { uploadId: string }).uploadId;
      await runtime.deps.storage.put(versionStorageKey(id, versionId, "next.tar"), new Blob([BODY]).stream(), "application/x-tar", BODY.length);
    });

    test.each(["gone", "readable", "concurrent", "concurrent and larger"])("creation alone completes it once and cannot read it again, session %s", async (state) => {
      const { uploadSessions, storage } = runtime.deps;
      const session = await uploadSessions.find(versionId);
      if (state.startsWith("concurrent")) {
        const head = storage.head.bind(storage);
        vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
          expect((await finish("u1", versionId)).status).toBe(201);
          const object = (await head(key))!;
          return state === "concurrent" ? object : { ...object, size: object.size + 1 };
        });
      } else {
        expect(await checked(await finish("editor", versionId), completedUploadResponseSchema)).toMatchObject({ version: { id: versionId } });
        if (state === "readable") vi.spyOn(uploadSessions, "find").mockResolvedValueOnce(session);
      }
      expect(await missing(await finish("editor", versionId))).toEqual(await missing(await finish("editor", unknown)));
      expect((await finish("u1", versionId)).status).toBe(201);
    });

    test("a version whose write is stored but reports an error is read as a repetition", async () => {
      const { versions } = runtime.deps;
      const before = await versions.count(id);
      const { createVersion } = SqlAtomicWrites.prototype;
      const write = vi.spyOn(SqlAtomicWrites.prototype, "createVersion").mockImplementationOnce(async function (this: SqlAtomicWrites, row) {
        await createVersion.call(this, row);
        throw new Error("no answer from the database");
      });
      expect(await missing(await finish("editor", versionId))).toEqual(await missing(await finish("editor", unknown)));
      write.mockRestore();
      expect(await versions.count(id)).toBe(before + 1);
      expect((await finish("u1", versionId)).status).toBe(201);
    });

    test("a version added while a failed completion looks for it is read as a repetition", async () => {
      const { blobRefs, storage } = runtime.deps;
      const find = blobRefs.find.bind(blobRefs);
      vi.spyOn(storage, "head").mockRejectedValueOnce(new Error("storage is unavailable"));
      const reservation = vi.spyOn(blobRefs, "find").mockImplementationOnce(async (key) => {
        const reserved = await find(key);
        expect((await finish("u1", versionId)).status).toBe(201);
        return reserved;
      });
      expect(await missing(await finish("editor", versionId))).toEqual(await missing(await finish("editor", unknown)));
      expect(reservation).toHaveBeenCalled();
    });

    test("every role that may create and read gets the same version again, and nothing is written", async () => {
      const { uploadSessions, extractionQueue, storageUsage, versions, jobs, eventLog } = runtime.deps;
      const session = await uploadSessions.find(versionId);
      const queue = vi.spyOn(extractionQueue!, "send");
      const reply = await checked(await finish("u1", versionId), completedUploadResponseSchema);
      const stored = async () => ({
        usage: await storageUsage.get("project:p1"), versions: await versions.count(id),
        jobs: await jobs.list({ scope: { kind: "project", projectId: "p1" } }), lastEvent: await eventLog.store.latestSeq("p1"),
      });
      const before = await stored();
      for (const user of ["owner", "admin", "u1"]) {
        for (const found of [null, session]) {
          vi.spyOn(uploadSessions, "find").mockResolvedValueOnce(found);
          const repeat = await finish(user, versionId);
          expect(repeat.status).toBe(201);
          expect(await checked(repeat, completedUploadResponseSchema)).toStrictEqual(reply);
        }
      }
      expect(await stored()).toEqual(before);
      expect(queue).toHaveBeenCalledOnce();
      for (const user of ["viewer", "outside", ""]) {
        expect(await missing(await finish(user, versionId))).toEqual(await missing(await finish(user, unknown)));
      }
    });
  });
});

describe("multipart completion", () => {
  beforeEach(() => start("false"));

  test.each(["asset", "version"])("the %s session and its reservation survive a rejected part", async (kind) => {
    const parent = kind === "version" ? await openSession() : undefined;
    if (parent) {
      await put(parent);
      expect((await complete(parent)).status).toBe(201);
    }
    const id = await openSession(2, parent);
    const key = parent ? versionStorageKey(parent, id, "f.txt") : `assets/${id}/f.txt`;
    const { blobRefs, uploadSessions, presignedUrls, storage } = runtime.deps;
    const session = await uploadSessions.find(id);
    const reservation = await blobRefs.find(key);
    expect(reservation?.state).toBe("uploading");
    const { client } = await fakeStore(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (body.includes("<ETag>wrong</ETag>")) return void res.writeHead(400).end(errorXml("InvalidPart"));
      await storage.put(key, new Blob([BODY]).stream(), "text/plain", BODY.length);
      res.end("<CompleteMultipartUploadResult/>");
    });
    const store = new S3PresignedUrlGenerator(client);
    presignedUrls!.completeMultipartUpload = store.completeMultipartUpload.bind(store);
    const finish = (etag: string) => call("POST", `/api/v1/assets/uploads/${id}/complete`, {
      parts: [{ partNumber: 1, etag }, { partNumber: 2, etag: "b" }],
    });
    const denied = await finish("wrong");
    expect(denied.status).toBe(400);
    const problem = await denied.json();
    expect(problem).toMatchObject({ code: "invalid_parts", status: 400 });
    expect(JSON.stringify(problem)).not.toContain("it broke");
    expect(await uploadSessions.find(id)).toEqual(session);
    expect(await blobRefs.find(key)).toEqual(reservation);
    expect((await finish("a")).status).toBe(201);
  });

  test.each([[400, "Unknown"], [503, "InvalidPart"]] as const)("a %i %s stays a server failure", async (status, code) => {
    const id = await openSession(2);
    const { client } = await fakeStore((_, res) => void res.writeHead(status).end(errorXml(code)));
    const store = new S3PresignedUrlGenerator(client);
    runtime.deps.presignedUrls!.completeMultipartUpload = store.completeMultipartUpload.bind(store);
    const res = await call("POST", `/api/v1/assets/uploads/${id}/complete`, { parts: [{ partNumber: 1, etag: "a" }] });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "internal_error" });
    expect(await runtime.deps.uploadSessions.find(id)).not.toBeNull();
  });

  test("an object assembled despite a part error completes normally", async () => {
    const id = await openSession(2);
    const { client } = await fakeStore(async (_, res) => {
      await put(id);
      res.writeHead(400).end(errorXml("InvalidPart"));
    });
    const store = new S3PresignedUrlGenerator(client);
    runtime.deps.presignedUrls!.completeMultipartUpload = store.completeMultipartUpload.bind(store);
    const res = await call("POST", `/api/v1/assets/uploads/${id}/complete`, { parts: [{ partNumber: 1, etag: "a" }] });
    expect(res.status).toBe(201);
  });
});

async function checked<T>(response: Response, schema: z.ZodType<T>) {
  const body: unknown = await response.json();
  expect(response.ok).toBe(true);
  const parsed = schema.parse(body);
  // A schema may strip unknown keys, even on a nested version.
  expect(parsed).toStrictEqual(body);
  return parsed;
}

test("asset and version uploads, reads and changes match their API schemas", async () => {
  await start("false");
  const { deps } = runtime;
  await deps.projects.save({ id: "p1", ownerId: "owner", name: "P", createdAt: 1, updatedAt: 1 });
  app = createApp({ ...deps, auth: (await siteFixture()).deps.auth });
  const headers = { Authorization: `Bearer ${await token("owner")}`, "X-Project-Id": "p1" };
  const upload = (path: string) => app.request(path, {
    method: "POST", body: BODY,
    headers: { ...headers, "Content-Type": "text/plain", "Content-Length": String(BODY.length), "X-Filename": "f.txt" },
  });
  const send = (path: string, method = "GET", body?: object) => app.request(path, {
    method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const root = "/api/v1/assets";
  const { asset } = await checked(await upload(root), uploadResultResponseSchema);
  expectTypeOf(asset.expiresAt).toEqualTypeOf<number | undefined>();
  expect(asset).not.toHaveProperty("expiresAt");
  expect(assetResponseSchema.safeParse({ asset: { ...asset, expiresAt: 0 } }).success).toBe(false);
  expect(asset).toMatchObject({ access: "public", spa: false });
  const stored = (await deps.metadata.find(asset.id))!;
  expectTypeOf(stored.expiresAt).toEqualTypeOf<number>();
  expect(stored.expiresAt).toBe(0);
  const path = root + "/" + asset.id;
  expect((await checked(await send(root), assetListResponseSchema)).assets).toEqual([asset]);
  const initial = await checked(await send(path), assetResponseSchema);
  expect(initial.asset.currentVersion?.version).toBe(0);
  const { version } = await checked(await upload(path), versionUploadResultResponseSchema);
  const versions = path + "/versions";
  const item = versions + "/" + version.id;
  expect((await checked(await send(item), versionResponseSchema)).version).toEqual(version);
  expect((await checked(await send(versions), versionListResponseSchema)).versions).toContainEqual(version);
  const detail = await checked(await send(path), assetResponseSchema);
  expect(detail.asset.currentVersion).toEqual(version);
  const userMeta = { a: null, b: [null, { c: null, d: false }], count: 0, label: "" };
  const updated = await checked(await send(item, "PATCH", { userMeta }), versionResponseSchema);
  expect(updated.version.userMeta).toStrictEqual(userMeta);
  const changed = await checked(await send(path, "PATCH", { userMeta, description: "", access: "restricted" }), assetResponseSchema);
  expect(changed.asset).toMatchObject({ access: "restricted", description: "", userMeta, currentVersion: { userMeta } });
  const active = (versionId: string | null) => send(path + "/active-version", "PUT", { versionId });
  expect((await checked(await active(version.id), assetResponseSchema)).asset.activeVersionId).toBe(version.id);
  expect((await checked(await active(null), assetResponseSchema)).asset).not.toHaveProperty("activeVersionId");
  for (const expiresAt of [1, Date.now() + 100_000, null]) {
    const result = await checked(await send(path, "PATCH", { expiresAt }), assetResponseSchema);
    if (expiresAt !== null) expect(result.asset.expiresAt).toBe(expiresAt);
    else expect(result.asset).not.toHaveProperty("expiresAt");
    expect((await deps.metadata.find(asset.id))?.expiresAt).toBe(expiresAt ?? 0);
  }
  await deps.metadata.update(asset.id, { expiresAt: -1 });
  expect((await checked(await send(path), assetResponseSchema)).asset).not.toHaveProperty("expiresAt");
});

test("first and repeated completions match the same upload schema for assets and versions", async () => {
  await start("false");
  const parent = await openSession();
  await put(parent);
  const first = await checked(await complete(parent), completedUploadResponseSchema);
  expect(first).toMatchObject({ asset: { expiresAt: expect.any(Number) } });
  const list = await checked(await call("GET", "/api/v1/assets"), assetListResponseSchema);
  expect(list.assets).toEqual([expect.objectContaining({ id: parent, expiresAt: expect.any(Number) })]);
  expect(await checked(await complete(parent), completedUploadResponseSchema)).toStrictEqual(first);
  const id = await openSession(undefined, parent);
  await runtime.deps.storage.put(versionStorageKey(parent, id, "f.txt"), new Blob([BODY]).stream(), "text/plain", BODY.length);
  const version = await checked(await complete(id), completedUploadResponseSchema);
  expect(version).toMatchObject({ version: { id, assetId: parent } });
  expect(await checked(await complete(id), completedUploadResponseSchema)).toStrictEqual(version);
});
