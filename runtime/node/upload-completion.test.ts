// Who may complete an upload, with what, and when.
//
// Completing it again must not bring its asset back after a delete. The
// new row would have none of the settings the old one had, so a restricted
// file would be public. Two ways lead there: a session that is still readable
// after it was used, and a completion that overlaps the delete.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { siteFixture, token } from "../../adapters/memory/site-fixture";
import { createApp } from "../../core/app";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const BODY = "the client's bytes";

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let caller: string;

async function start(blobStorage: string) {
  runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: blobStorage });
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

async function openSession(partCount?: number): Promise<string> {
  const res = await call("POST", "/api/v1/assets/uploads", {
    filename: "f.txt", contentType: "text/plain", size: BODY.length, contentEncoding: "identity", ...(partCount && { partCount }),
    sha256: createHash("sha256").update(BODY).digest("hex"),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { uploadId: string }).uploadId;
}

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
