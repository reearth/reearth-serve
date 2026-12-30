import { describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { protect } from "../../../adapters/memory/fixture";
import type { Deps } from "../../types";
import { issueCredential } from "../credential";
import { base64Of, crc32cBase64, createHasher } from "../hash";
import type { BucketName, CredentialId, ObjectKey } from "../model";
import { contentRangeOf, declaredHashesOf, MIN_CHUNK_BYTES } from "./app";
import {
  API, API_HOST, GO_LIST_PARAMS, JWT_BEARER, accessToken, assertion, bearer, compatFixture, issuedAhead, keyFor, multipart, onApi,
  postToken, signedUrl, type Fixture,
} from "../../../adapters/memory/gcs-fixture";

describe("POST /token", () => {
  test("a missing grant_type is invalid_request", async () => {
    const f = await compatFixture();
    const res = await postToken(f, { assertion: await assertion(await keyFor(f)) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });

  test("a form over the limit is refused, and no more of it is read than that", async () => {
    const f = await compatFixture();
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 16 * 1024;
        if (sent > 1024 * 1024) controller.close();
        else controller.enqueue(new Uint8Array(16 * 1024).fill(97));
      },
    });
    const res = await onApi(f, "/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: endless, duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
    expect(sent).toBeLessThan(256 * 1024);
  });

  test("an assertion issued ten years ahead buys no token, and is no bearer either", async () => {
    const f = await compatFixture();
    const keyFile = await keyFor(f);
    const res = await postToken(f, { grant_type: JWT_BEARER, assertion: await issuedAhead(keyFile, keyFile.token_uri) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
    expect((await onApi(f, "/storage/v1/b/media/o/k", { headers: bearer(await issuedAhead(keyFile, API)) })).status).toBe(401);
  });

  test("an assertion signed with another key is invalid_grant", async () => {
    const f = await compatFixture();
    const keyFile = await keyFor(f);
    const other = await keyFor(f);
    const res = await onApi(f, "/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: await assertion({ ...keyFile, private_key: other.private_key }),
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_grant", error_description: "Invalid JWT assertion." });
  });
});

describe("objects.get before objects are served", () => {
  test("a missing key answers 404 in the JSON shape the Go client maps to ErrObjectNotExist", async () => {
    const f = await compatFixture();
    const token = await accessToken(f, await keyFor(f));
    const res = await onApi(f, "/storage/v1/b/media/o/assets%2Fab%2Fmissing.txt?alt=json&prettyPrint=false", { headers: bearer(token) });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 404, errors: [{ reason: "notFound" }] } });
  });

  test("a self-signed JWT bearer reaches the same 404", async () => {
    const f = await compatFixture();
    const keyFile = await keyFor(f);
    const res = await onApi(f, "/storage/v1/b/media/o/missing", { headers: bearer(await assertion(keyFile, API)) });
    expect(res.status).toBe(404);
  });

  test("a bucket outside the grant, in another project or the same one, answers exactly like an unknown bucket", async () => {
    const f = await compatFixture();
    await f.deps.projects.save({ id: "p2", name: "P2", createdAt: 0, updatedAt: 0, ownerId: "u2", workspaceId: "ws2" });
    await f.compat.insertBucket({ name: "tenant-b" as BucketName, projectId: "p2", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
    const token = await accessToken(f, await keyFor(f));
    const answer = async (bucket: string) => {
      const res = await onApi(f, `/storage/v1/b/${bucket}/o/k`, { headers: bearer(token) });
      return { status: res.status, body: await res.json() };
    };
    const unknown = await answer("nope-bucket");
    expect(unknown).toMatchObject({ status: 404, body: { error: { message: "The specified bucket does not exist.", errors: [{ reason: "notFound" }] } } });
    expect(await answer("tenant-b")).toEqual(unknown);
    expect(await answer("other")).toEqual(unknown);
  });

  test("a bucket the grant reaches but the authorizer refuses is 403", async () => {
    const f = await compatFixture({ serviceAuthorizer: { check: async () => false } });
    const token = await accessToken(f, await keyFor(f));
    const res = await onApi(f, "/storage/v1/b/media/o/k", { headers: bearer(token) });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 403, errors: [{ reason: "forbidden" }] } });
  });
});


describe("objects", () => {
  async function editor() {
    const f = await compatFixture();
    await f.deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
    return { f, headers: bearer(await accessToken(f, await keyFor(f, "editor"))) };
  }

  test("a delete with a stale generation leaves the object readable", async () => {
    const { f, headers } = await editor();
    const path = "/storage/v1/b/media/o/a.txt";
    const put = await onApi(f, "/media/a.txt", { method: "PUT", headers: { ...headers, "Content-Length": "3" }, body: "abc" });
    expect(put.status).toBe(200);
    const refused = await onApi(f, `${path}?ifGenerationMatch=5`, { method: "DELETE", headers });
    const read = await onApi(f, path, { headers });
    expect([refused.status, read.status]).toEqual([412, 200]);
  });

  test("delete requires all conditions on the live generation, also on retry", async () => {
    const { f, headers } = await editor();
    const put = () => onApi(f, "/media/k", { method: "PUT", headers: { ...headers, "Content-Length": "1" }, body: "a" });
    const del = (q: string) => onApi(f, `/storage/v1/b/media/o/k?${q}`, { method: "DELETE", headers });
    const g = (await put()).headers.get("x-goog-generation");
    for (const [query, status] of [
      ["generation=5", 404], ["ifGenerationMatch=0", 412], [`ifGenerationNotMatch=${g}`, 412],
      ["ifMetagenerationMatch=", 501], ["ifMetagenerationNotMatch=1", 501],
      ["generation=9223372036854775808", 400], ["generation=12345678901234567890", 400],
      ["generation=", 400], ["ifGenerationMatch=-1", 400], ["ifGenerationNotMatch=1.5", 400],
      [`ifGenerationMatch=${g}&ifGenerationMatch=2`, 400], [`generation=${g}&ifGenerationMatch=2`, 412],
    ] as const) expect((await del(query)).status, query).toBe(status);
    const match = `ifGenerationMatch=${g}`;
    expect((await del(`generation=${g}&${match}&ifGenerationNotMatch=0&prettyPrint=false`)).status).toBe(204);
    expect((await del(match)).status).toBe(404);
    await put();
    expect((await del(match)).status).toBe(412);
  });

  test("object conditions require a credential", async () => {
    const f = await compatFixture();
    const path = "/storage/v1/b/media/o/k";
    for (const [method, url] of [["GET", path], ["GET", path + "?alt=media"], ["HEAD", "/media/k"],
      ["GET", "/download" + path], ["DELETE", path], ["PUT", path], ["PATCH", path]]) {
      expect((await onApi(f, url, { method, headers: { "x-goog-if-generation-match": "0" } })).status).toBe(401);
    }
  });

  test("a multipart write is described, listed and deleted the way the Go client reads it", async () => {
    const { f, headers } = await editor();
    const upload = multipart({ name: "assets/ab/a.txt", contentType: "text/plain", metadata: { k: "v" }, crc32c: "Yk9x6g==" }, "small body");
    const written = await onApi(f, "/upload/storage/v1/b/media/o?alt=json&name=assets%2Fab%2Fa.txt&prettyPrint=false&projection=full&uploadType=multipart", {
      method: "POST", headers: { ...headers, ...upload.headers }, body: upload.body,
    });
    expect(written.status).toBe(200);
    const resource = await written.json();
    expect(resource).toMatchObject({
      kind: "storage#object", name: "assets/ab/a.txt", bucket: "media", metageneration: "1",
      contentType: "text/plain", size: "10", crc32c: "Yk9x6g==", md5Hash: "KJ2vAHjAOf4oawDFYf2glw==", metadata: { k: "v" },
    });
    expect((resource as { generation: string }).generation).toMatch(/^\d{16}$/);

    const got = await onApi(f, "/storage/v1/b/media/o/assets%2Fab%2Fa.txt?alt=json&prettyPrint=false&projection=full", { headers });
    expect(await got.json()).toEqual(resource);

    const listed = await onApi(f, `/storage/v1/b/media/o?${GO_LIST_PARAMS}`.replace("delimiter=&", "delimiter=%2F&"), { headers });
    expect(await listed.json()).toEqual({ kind: "storage#objects", prefixes: ["assets/"], items: [] });
    const inFolder = await onApi(f, `/storage/v1/b/media/o?${GO_LIST_PARAMS}&prefix=assets%2Fab%2F`, { headers });
    expect(await inFolder.json()).toEqual({ kind: "storage#objects", items: [resource] });

    for (const name of ["assets%2Fab%2Fa.txt", "assets%2Fab%2Fa.txt", "never-written"]) {
      expect((await onApi(f, `/storage/v1/b/media/o/${name}`, { method: "DELETE", headers })).status).toBe(204);
    }
    expect((await onApi(f, "/storage/v1/b/media/o/assets%2Fab%2Fa.txt", { headers })).status).toBe(404);
  });

  test("a declared hash that does not match the bytes is refused and nothing is written", async () => {
    const { f, headers } = await editor();
    const upload = multipart({ name: "k", crc32c: "AAAAAA==" }, "small body");
    const res = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=multipart", { method: "POST", headers: { ...headers, ...upload.headers }, body: upload.body });
    expect(res.status).toBe(400);
    expect(f.compat.bindings.size).toBe(0);
  });

  test("uploadType=media needs a Content-Length", async () => {
    const { f, headers } = await editor();
    const stream = new Blob(["abc"]).stream();
    const res = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=media&name=k", {
      method: "POST", headers, body: stream, duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(411);
    const sized = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=media&name=k", {
      method: "POST", headers: { ...headers, "Content-Type": "text/plain", "Content-Length": "3" }, body: "abc",
    });
    expect(await sized.json()).toMatchObject({ name: "k", size: "3", md5Hash: "kAFQmDzST7DWlj99KOF/cg==" });
  });

  test.each([["10"], ["2"], ["0"]])("a media upload whose Content-Length is %s for a 3-byte body is 400 and stores nothing", async (length) => {
    const { f, headers } = await editor();
    const res = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=media&name=k", {
      method: "POST", headers: { ...headers, "Content-Type": "text/plain", "Content-Length": length }, body: "abc",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 400, errors: [{ reason: "invalid" }] } });
    expect(f.compat.bindings.size).toBe(0);
    expect([...f.metadata.assets.values()].filter((a) => a.projectId === "p1")).toHaveLength(0);
  });

  test.each([["0x2"], ["1e0"], ["1.0"], ["-1"], ["0"], ["abc"]])("maxResults=%s is 400", async (value) => {
    const { f, headers } = await editor();
    expect((await onApi(f, `/storage/v1/b/media/o?maxResults=${value}`, { headers })).status).toBe(400);
  });

  test.each([
    ["matchGlob=*.txt"],
    ["versions=true"],
    ["delimiter=-"],
  ])("a listing with %s answers 501", async (param) => {
    const { f, headers } = await editor();
    expect((await onApi(f, `/storage/v1/b/media/o?${param}`, { headers })).status).toBe(501);
  });

  test("a viewer's write is 403", async () => {
    const f = await compatFixture();
    const headers = bearer(await accessToken(f, await keyFor(f, "viewer")));
    const upload = multipart({ name: "k" }, "x");
    const res = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=multipart", { method: "POST", headers: { ...headers, ...upload.headers }, body: upload.body });
    expect(res.status).toBe(403);
  });
});

describe("resumable uploads", () => {
  async function editor() {
    const f = await compatFixture();
    return { f, headers: bearer(await accessToken(f, await keyFor(f, "editor"))) };
  }

  async function begin(f: Fixture, headers: Record<string, string>) {
    const res = await onApi(f, "/upload/storage/v1/b/media/o?alt=json&name=big.txt&prettyPrint=false&projection=full&uploadType=resumable", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", "X-Upload-Content-Type": "text/plain; charset=utf-8" },
      body: JSON.stringify({ bucket: "media", name: "big.txt", metadata: { k: "v" } }),
    });
    expect(res.status).toBe(200);
    const location = new URL(res.headers.get("Location")!);
    expect(location.origin).toBe(API);
    return `${location.pathname}${location.search}`;
  }

  test("the Go client's exchange: begin, an incomplete chunk acknowledged without a 308, then the final chunk with its CRC32C", async () => {
    const { f, headers } = await editor();
    const session = await begin(f, headers);
    const first = "x".repeat(MIN_CHUNK_BYTES);
    const chunk = await onApi(f, session, {
      method: "POST", headers: { ...headers, "Content-Range": "bytes 0-262143/*", "X-GUploader-No-308": "yes" }, body: first,
    });
    expect(chunk.status).toBe(200);
    expect(chunk.headers.get("X-Http-Status-Code-Override")).toBe("308");
    expect(chunk.headers.get("Range")).toBe("bytes=0-262143");

    const status = await onApi(f, session, { method: "PUT", headers: { ...headers, "Content-Range": "bytes */*" } });
    expect(status.status).toBe(308);
    expect(status.headers.get("Range")).toBe("bytes=0-262143");

    const whole = createHasher();
    whole.update(new TextEncoder().encode(`${first}world`));
    const { md5, crc32c } = whole.digest();
    const final = await onApi(f, session, {
      method: "POST",
      headers: { ...headers, "Content-Range": "bytes 262144-262148/262149", "X-GUploader-No-308": "yes", "X-Goog-Hash": `crc32c=${crc32cBase64(crc32c)}` },
      body: "world",
    });
    expect(final.status).toBe(200);
    expect(await final.json()).toMatchObject({
      name: "big.txt", size: "262149", contentType: "text/plain; charset=utf-8", metadata: { k: "v" },
      md5Hash: base64Of(md5), crc32c: crc32cBase64(crc32c),
    });
  });

  test.each([
    ["of an unknown total", `bytes 0-${MIN_CHUNK_BYTES - 2}/*`, MIN_CHUNK_BYTES - 1],
    ["short of the total", "bytes 0-9/20", 10],
  ])("a chunk under 256 KiB %s is 400 and stores nothing", async (_, range, size) => {
    const { f, headers } = await editor();
    const session = await begin(f, headers);
    const res = await onApi(f, session, { method: "PUT", headers: { ...headers, "Content-Range": range }, body: "x".repeat(size) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("at least 262144 bytes");
    expect((await f.deps.storage.list("compat-staging/")).keys).toEqual([]);
  });

  test("a final chunk whose X-Goog-Hash does not match is 400 and stores nothing", async () => {
    const { f, headers } = await editor();
    const session = await begin(f, headers);
    const res = await onApi(f, session, {
      method: "PUT", headers: { ...headers, "Content-Range": "bytes 0-10/11", "X-Goog-Hash": "crc32c=AAAAAA==" }, body: "hello world",
    });
    expect(res.status).toBe(400);
    expect(f.compat.bindings.size).toBe(0);
  });

  test("another credential on the same bucket cannot continue the session", async () => {
    const { f, headers } = await editor();
    const session = await begin(f, headers);
    const other = bearer(await accessToken(f, await keyFor(f, "editor")));
    const res = await onApi(f, session, { method: "PUT", headers: { ...other, "Content-Range": "bytes 0-2/3" }, body: "abc" });
    expect(res.status).toBe(404);
    const unknown = await onApi(f, session.replace(/upload_id=\w+/, "upload_id=nope"), { method: "PUT", headers: { ...other, "Content-Range": "bytes 0-2/3" }, body: "abc" });
    expect([unknown.status, await unknown.text()]).toEqual([404, await res.text()]);
  });

  test("a credential of another bucket gets one answer for a session, whether or not it exists", async () => {
    const { f, headers } = await editor();
    const session = await begin(f, headers);
    const elsewhere = bearer(await accessToken(f, await keyFor(f, "editor", "other")));
    const ask = async (path: string) => {
      const res = await onApi(f, path, { method: "PUT", headers: { ...elsewhere, "Content-Range": "bytes */*" } });
      return [res.status, await res.text()];
    };
    const answer = await ask(session);
    expect(answer[0]).toBe(404);
    expect(answer).toEqual(await ask(session.replace(/upload_id=\w+/, "upload_id=nope")));
  });

  test("DELETE on the session cancels it with 499, and the session is then unknown", async () => {
    const { f, headers } = await editor();
    const session = await begin(f, headers);
    const chunk = await onApi(f, session, {
      method: "PUT", headers: { ...headers, "Content-Range": "bytes 0-262143/*" }, body: "x".repeat(MIN_CHUNK_BYTES),
    });
    expect(chunk.status).toBe(308);
    const cancel = await onApi(f, session, { method: "DELETE", headers });
    expect(cancel.status).toBe(499);
    const status = await onApi(f, session, { method: "PUT", headers: { ...headers, "Content-Range": "bytes */*" } });
    expect(status.status).toBe(404);
    expect((await f.deps.storage.list("compat-staging/")).keys).toEqual([]);
  });

  test.each([
    ["bytes 0-9/*", { start: 0, size: 10, total: null }],
    ["bytes 10-19/20", { start: 10, size: 10, total: 20 }],
    ["bytes */20", { start: null, size: 0, total: 20 }],
    ["bytes */*", "query"],
    ["bytes 9-0/*", null],
    ["bytes 0-20/20", null],
    ["bytes=0-9/*", null],
    [undefined, null],
  ])("Content-Range %s", (header, want) => {
    expect(contentRangeOf(header)).toEqual(want);
  });

  test.each([
    [undefined, { crc32c: null, md5: null }],
    ["crc32c=yZRlqg==", { crc32c: 0xc99465aa, md5: null }],
    ["crc32c=yZRlqg==,md5=XrY7u+Ae7tCTyyK7j1rNww==", { crc32c: 0xc99465aa, md5: expect.any(Uint8Array) }],
    ["crc32c=AAAA", null],
    ["md5=!!", null],
  ])("X-Goog-Hash %s", (header, want) => {
    expect(declaredHashesOf(header)).toEqual(want);
  });
});

describe("a failing dependency", () => {
  const failure = new Error("store down");

  function throwing(f: Fixture, method: "findCredential" | "findCredentialByEmail") {
    Object.assign(f.compat, { [method]: async () => { throw failure; } });
    return vi.spyOn(console, "error").mockImplementation(() => {});
  }

  test("answers 500 in the GCS JSON or XML error shape the client can parse", async () => {
    const f = await compatFixture();
    const keyFile = await keyFor(f);
    const logged = throwing(f, "findCredential");
    const json = await onApi(f, "/storage/v1/b/media/o/k", { headers: bearer(await assertion(keyFile, API)) });
    expect(json.status).toBe(500);
    expect(await json.json()).toMatchObject({ error: { code: 500, errors: [{ reason: "backendError" }] } });
    const xml = await onApi(f, "/media/k", { headers: bearer(await assertion(keyFile, API)) });
    expect(xml.status).toBe(500);
    expect(await xml.text()).toContain("<Code>InternalError</Code>");
    expect(logged).toHaveBeenCalledWith(failure);
    logged.mockRestore();
  });

  test("answers an RFC 6749 JSON error at /token", async () => {
    const f = await compatFixture();
    const keyFile = await keyFor(f);
    const logged = throwing(f, "findCredentialByEmail");
    const res = await postToken(f, { grant_type: JWT_BEARER, assertion: await assertion(keyFile) });
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "server_error", error_description: "The token endpoint failed." });
    expect(logged).toHaveBeenCalledWith(failure);
    logged.mockRestore();
  });
});

describe("bearer auth", () => {
  test("no credential is 401 in the JSON or XML shape of the path", async () => {
    const f = await compatFixture();
    const json = await onApi(f, "/storage/v1/b/media/o/k");
    expect(json.status).toBe(401);
    expect(await json.json()).toMatchObject({ error: { code: 401, errors: [{ reason: "authError" }] } });
    const xml = await onApi(f, "/media/k");
    expect(xml.status).toBe(401);
    expect(await xml.text()).toContain("<Code>AuthenticationRequired</Code>");
  });

  test("revoking the credential turns its cached access token away with 401", async () => {
    const f = await compatFixture();
    const keyFile = await keyFor(f);
    const token = await accessToken(f, keyFile);
    await f.compat.revokeCredential("p1", keyFile.private_key_id as CredentialId, Date.now());
    expect((await onApi(f, "/storage/v1/b/media/o/k", { headers: bearer(token) })).status).toBe(401);
  });
});

describe("object reads", () => {
  const BODY = "hello, compat reader";
  const MD5 = createHash("md5").update(BODY).digest("base64");

  async function written(path = "/media/assets/ab/r.txt", body: string | Uint8Array = BODY, headers: Record<string, string> = {}) {
    const f = await compatFixture();
    const auth = bearer(await accessToken(f, await keyFor(f, "editor")));
    const put = await onApi(f, path, {
      method: "PUT", headers: { ...auth, "Content-Type": "text/plain", "Content-Length": String(body.length), ...headers }, body: body as BodyInit,
    });
    expect(put.status).toBe(200);
    const viewer = bearer(await accessToken(f, await keyFor(f, "viewer")));
    return { f, auth: viewer, generation: put.headers.get("x-goog-generation")! };
  }

  test("generation conditions select metadata, downloads and XML reads", async () => {
    const { f, auth, generation: g } = await written();
    const path = "/storage/v1/b/media/o/assets%2Fab%2Fr.txt";
    for (const base of [path + "?", path + "?alt=media&", "/download" + path + "?", "/media/assets/ab/r.txt?"]) {
      const get = (query: string, headers = {}, method = "GET") => onApi(f, base + query, { method, headers: { ...auth, ...headers } });
      expect((await get(`generation=${g}&ifGenerationMatch=${g}&ifGenerationNotMatch=0`)).status).toBe(200);
      expect((await get("generation=1")).status).toBe(404);
      expect((await get("ifGenerationMatch=0")).status).toBe(412);
      const same = await get(`ifGenerationNotMatch=${g}`, { "If-Match": '"other"' });
      expect([same.status, await same.text()]).toEqual([304, ""]);
      if (base === path + "?") expect(same.headers.has("ETag")).toBe(false);
      else {
        const cached = await get("", { "If-None-Match": "*" });
        expect(cached.status).toBe(304);
        expect(Object.fromEntries(same.headers)).toEqual(Object.fromEntries(cached.headers));
      }
      expect((await get("ifMetagenerationMatch=1")).status).toBe(501);
      expect((await get("ifMetagenerationNotMatch=")).status).toBe(501);
      expect((await get("", { "x-goog-if-generation-match": "1" }, "HEAD")).status).toBe(412);
      expect((await get("", { "x-goog-if-generation-match": g })).status).toBe(200);
      for (const name of ["generation-not-match", "metageneration-match", "metageneration-not-match"]) {
        expect((await get("", { [`x-goog-if-${name}`]: "1" })).status).toBe(501);
      }
    }
  });

  test("an XML GET serves the bytes with the object's stored headers and its hash", async () => {
    const { f, auth, generation } = await written();
    const res = await onApi(f, "/media/assets/ab/r.txt", { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BODY);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "x-goog-generation": generation,
      "x-goog-metageneration": "1",
      "x-goog-stored-content-length": String(BODY.length),
      "x-goog-stored-content-encoding": "identity",
      "content-length": String(BODY.length),
      "cache-control": "private, max-age=0, must-revalidate",
      "x-content-type-options": "nosniff",
    });
    expect(res.headers.get("x-goog-hash")).toContain(`md5=${MD5}`);
  });

  test("a HEAD answers the same headers and no body", async () => {
    const { f, auth, generation } = await written();
    const res = await onApi(f, "/media/assets/ab/r.txt", { method: "HEAD", headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-goog-generation")).toBe(generation);
    expect(res.headers.get("x-goog-stored-content-length")).toBe(String(BODY.length));
    expect(await res.text()).toBe("");
  });

  test("a range is 206 with those bytes and no hash", async () => {
    const { f, auth } = await written();
    const res = await onApi(f, "/media/assets/ab/r.txt", { headers: { ...auth, Range: "bytes=0-4" } });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("Content-Range")).toBe(`bytes 0-4/${BODY.length}`);
    expect(res.headers.get("x-goog-hash")).toBeNull();
  });

  test("a matching If-None-Match is 304 with no hash", async () => {
    const { f, auth } = await written();
    const etag = (await onApi(f, "/media/assets/ab/r.txt", { headers: auth })).headers.get("ETag")!;
    const res = await onApi(f, "/media/assets/ab/r.txt", { headers: { ...auth, "If-None-Match": etag } });
    expect(res.status).toBe(304);
    expect(res.headers.get("x-goog-hash")).toBeNull();
  });

  test("a gzip object passes through to a client that accepts gzip, with its hash, and is decompressed without one", async () => {
    const gz = gzipSync(Buffer.from(BODY));
    const { f, auth } = await written("/media/assets/ab/r.txt.gz", gz, { "Content-Encoding": "gzip" });
    const raw = await onApi(f, "/media/assets/ab/r.txt.gz", { headers: { ...auth, "Accept-Encoding": "gzip" } });
    expect(raw.headers.get("Content-Encoding")).toBe("gzip");
    expect(Buffer.from(await raw.arrayBuffer()).equals(gz)).toBe(true);
    expect(raw.headers.get("x-goog-hash")).toContain(`md5=${createHash("md5").update(gz).digest("base64")}`);
    expect(raw.headers.get("x-goog-stored-content-encoding")).toBe("gzip");
    const plain = await onApi(f, "/media/assets/ab/r.txt.gz", { headers: { ...auth, "Accept-Encoding": "identity" } });
    expect(plain.headers.get("Content-Encoding")).toBeNull();
    expect(await plain.text()).toBe(BODY);
    expect(plain.headers.get("x-goog-hash")).toBeNull();
  });

  test("JSON alt=media and the mediaLink path serve the bytes, and a stale generation is 404", async () => {
    const { f, auth, generation } = await written();
    const resource = await (await onApi(f, "/storage/v1/b/media/o/assets%2Fab%2Fr.txt", { headers: auth })).json() as { mediaLink: string };
    for (const path of ["/storage/v1/b/media/o/assets%2Fab%2Fr.txt?alt=media", new URL(resource.mediaLink).pathname + new URL(resource.mediaLink).search]) {
      const res = await onApi(f, path, { headers: auth });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(BODY);
    }
    const stale = await onApi(f, `/storage/v1/b/media/o/assets%2Fab%2Fr.txt?alt=media&generation=${BigInt(generation) - 1n}`, { headers: auth });
    expect(stale.status).toBe(404);
    expect(await stale.json()).toMatchObject({ error: { code: 404, errors: [{ reason: "notFound" }] } });
    expect((await onApi(f, `/media/assets/ab/r.txt?generation=${generation}`, { headers: auth })).status).toBe(200);
    expect((await onApi(f, "/media/assets/ab/r.txt?generation=x", { headers: auth })).status).toBe(400);
  });

  test("a missing key is NoSuchKey in XML and notFound in JSON", async () => {
    const { f, auth } = await written();
    const xml = await onApi(f, "/media/assets/ab/none.txt", { headers: auth });
    expect(xml.status).toBe(404);
    expect(await xml.text()).toContain("<Code>NoSuchKey</Code>");
    const json = await onApi(f, "/storage/v1/b/media/o/none.txt?alt=media", { headers: auth });
    expect(json.status).toBe(404);
    expect(await json.json()).toMatchObject({ error: { errors: [{ reason: "notFound" }] } });
  });

  test("no credential is 401 on every read path, and a bucket outside the grant reads as unknown", async () => {
    const { f, auth } = await written();
    for (const path of ["/media/assets/ab/r.txt", "/storage/v1/b/media/o/assets%2Fab%2Fr.txt?alt=media", "/download/storage/v1/b/media/o/assets%2Fab%2Fr.txt?alt=media"]) {
      expect((await onApi(f, path)).status).toBe(401);
    }
    const other = await onApi(f, "/other/assets/ab/r.txt", { headers: auth });
    expect(other.status).toBe(404);
    expect(await other.text()).toContain("<Code>NoSuchBucket</Code>");
  });

  test("a password or restricted asset reads through the API while /files still refuses a visitor", async () => {
    const { f, auth } = await written();
    const binding = await f.compat.findBinding("media" as BucketName, "assets/ab/r.txt" as ObjectKey);
    const assetId = binding?.kind === "object" ? binding.assetId : "";
    await protect(f.metadata, assetId, "pw");
    expect(await (await onApi(f, "/media/assets/ab/r.txt", { headers: auth })).text()).toBe(BODY);
    expect((await f.app.request(`http://localhost/files/${assetId}/r.txt`)).status).toBe(401);
    await f.metadata.setProtection(assetId, { access: "restricted" });
    expect(await (await onApi(f, "/media/assets/ab/r.txt", { headers: auth })).text()).toBe(BODY);
    expect((await f.app.request(`http://localhost/files/${assetId}/r.txt`)).status).toBe(401);
  });

  test("a Range on a gzip object is ignored, as GCS does under decompressive transcoding", async () => {
    const gz = gzipSync(Buffer.from(BODY));
    const { f, auth } = await written("/media/assets/ab/r.txt.gz", gz, { "Content-Encoding": "gzip" });
    for (const range of ["bytes=0-4", "bytes=10-", "bytes=-3"]) {
      const plain = await onApi(f, "/media/assets/ab/r.txt.gz", { headers: { ...auth, Range: range, "Accept-Encoding": "identity" } });
      expect(plain.status).toBe(200);
      expect(plain.headers.get("Content-Range")).toBeNull();
      expect(await plain.text()).toBe(BODY);
      const stored = await onApi(f, "/media/assets/ab/r.txt.gz", { headers: { ...auth, Range: range, "Accept-Encoding": "gzip" } });
      expect(stored.status).toBe(200);
      expect(stored.headers.get("Content-Encoding")).toBe("gzip");
      expect(Buffer.from(await stored.arrayBuffer()).equals(gz)).toBe(true);
    }
  });

  test("a version whose own bytes are gone reads as missing, never as the original upload's bytes", async () => {
    const { f, auth } = await written();
    const editor = bearer(await accessToken(f, await keyFor(f, "editor")));
    const again = await onApi(f, "/media/assets/ab/r.txt", {
      method: "PUT", headers: { ...editor, "Content-Type": "text/plain", "Content-Length": "3" }, body: "two",
    });
    expect(again.status).toBe(200);
    const binding = await f.compat.findBinding("media" as BucketName, "assets/ab/r.txt" as ObjectKey);
    const assetId = binding?.kind === "object" ? binding.assetId : "";
    const [version] = [...f.versions.versions.values()].filter((v) => v.assetId === assetId);
    await f.storage.delete(`assets/${assetId}/v/${version.id}/r.txt`);
    const res = await onApi(f, "/media/assets/ab/r.txt", { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("<Code>NoSuchKey</Code>");
  });

  test("an object stored br is sent as stored, labelled br, with its hash", async () => {
    const packed = Buffer.from([0x0b, 0x02, 0x80, 0x68, 0x69, 0x03]);
    const { f, auth } = await written("/media/assets/ab/r.br", packed, { "Content-Encoding": "br" });
    const res = await onApi(f, "/media/assets/ab/r.br", { headers: { ...auth, "Accept-Encoding": "br" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBe("br");
    expect(Buffer.from(await res.arrayBuffer()).equals(packed)).toBe(true);
    expect(res.headers.get("x-goog-hash")).toContain(`md5=${createHash("md5").update(packed).digest("base64")}`);
  });

  test("one ETag names the object on PUT, XML GET and HEAD, and the JSON resource, and If-None-Match compares against it", async () => {
    const f = await compatFixture();
    const auth = bearer(await accessToken(f, await keyFor(f, "editor")));
    const put = await onApi(f, "/media/e.txt", { method: "PUT", headers: { ...auth, "Content-Length": "3" }, body: "abc" });
    const resource = await (await onApi(f, "/storage/v1/b/media/o/e.txt", { headers: auth })).json() as { etag: string };
    const etag = `"${resource.etag}"`;
    expect(put.headers.get("ETag")).toBe(etag);
    expect((await onApi(f, "/media/e.txt", { headers: auth })).headers.get("ETag")).toBe(etag);
    expect((await onApi(f, "/media/e.txt", { method: "HEAD", headers: auth })).headers.get("ETag")).toBe(etag);
    expect((await onApi(f, "/media/e.txt", { headers: { ...auth, "If-None-Match": etag } })).status).toBe(304);
    expect((await onApi(f, "/storage/v1/b/media/o/e.txt?alt=media", { headers: { ...auth, "If-None-Match": etag } })).status).toBe(304);
  });

  test("the mediaLink path answers errors in the JSON shape", async () => {
    const f = await compatFixture();
    const res = await onApi(f, "/download/storage/v1/b/media/o/e.txt?alt=media");
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 401 } });
  });

  test.each(["text/plain;x=,text/html", "image/png;,text/html", "text/plain\r\nX: y"])(
    "a stored type of %j reads as a sandboxed octet-stream on every path, and its metadata says so",
    async (stored) => {
      const { f, auth } = await written();
      const binding = await f.compat.findBinding("media" as BucketName, "assets/ab/r.txt" as ObjectKey);
      const asset = f.metadata.assets.get(binding?.kind === "object" ? binding.assetId : "")!;
      f.metadata.assets.set(asset.id, { ...asset, contentType: stored });
      const reads = [
        ["XML GET", "/media/assets/ab/r.txt", "GET"],
        ["XML HEAD", "/media/assets/ab/r.txt", "HEAD"],
        ["alt=media", "/storage/v1/b/media/o/assets%2Fab%2Fr.txt?alt=media", "GET"],
        ["download", "/download/storage/v1/b/media/o/assets%2Fab%2Fr.txt?alt=media", "GET"],
      ];
      for (const [name, path, method] of reads) {
        const res = await onApi(f, path, { method, headers: auth });
        expect(res.status, name).toBe(200);
        expect(res.headers.get("Content-Type"), name).toBe("application/octet-stream");
        expect(res.headers.get("Content-Disposition"), name).toMatch(/^attachment;/);
        expect(res.headers.get("Content-Security-Policy"), name).toBe("sandbox");
      }
      const resource = await (await onApi(f, "/storage/v1/b/media/o/assets%2Fab%2Fr.txt", { headers: auth })).json();
      expect(resource).toMatchObject({ contentType: "application/octet-stream" });
      const listed = await (await onApi(f, "/storage/v1/b/media/o?prefix=assets%2Fab%2F", { headers: auth })).json() as { items: { contentType: string }[] };
      expect(listed.items.map((item) => item.contentType)).toEqual(["application/octet-stream"]);
    },
  );

  test.each(["acl", "uploadId", "encryption", "retention", "legalHold"])("an XML GET with ?%s answers 501 and not the bytes", async (name) => {
    const { f, auth } = await written();
    const res = await onApi(f, `/media/assets/ab/r.txt?${name}`, { headers: auth });
    expect(res.status).toBe(501);
    expect(await res.text()).not.toContain(BODY);
  });
});

describe("routes not built yet", () => {
  test("answer 501 in the GCS JSON or XML error shape", async () => {
    const f = await compatFixture();
    const token = await accessToken(f, await keyFor(f, "editor"));
    const compose = await onApi(f, "/storage/v1/b/media/o/k/compose", { method: "POST", headers: bearer(token) });
    expect(compose.status).toBe(501);
    expect(await compose.json()).toMatchObject({ error: { code: 501, errors: [{ reason: "notImplemented" }] } });
    const xml = await onApi(f, "/media", { headers: bearer(token) });
    expect(xml.status).toBe(501);
    expect(await xml.text()).toContain("<Code>NotImplemented</Code>");
  });
});

describe("hosts", () => {
  test("no apex route is reachable on the API host", async () => {
    const f = await compatFixture();
    expect((await onApi(f, "/api/v1/health")).status).toBe(401);
  });

  test("the API host wins over a site host suffix it falls under", async () => {
    const f = await compatFixture({ compatApiHost: "storage.localhost:8788", siteHostSuffix: ".localhost:8788" });
    const res = await f.app.request("http://storage.localhost:8788/media/k", { headers: { Host: "storage.localhost:8788" } });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("<Code>AuthenticationRequired</Code>");
  });

  test("a trailing-dot API host is still the API host", async () => {
    const f = await compatFixture();
    for (const host of [`${API_HOST}.`, `${API_HOST}.:443`]) {
      const res = await f.app.request(`${API}/api/v1/health`, { headers: { Host: host } });
      expect(res.status).toBe(401);
    }
  });

  test("the apex answers as before with the layer configured", async () => {
    const f = await compatFixture();
    expect((await f.app.request("/api/v1/health")).status).toBe(200);
  });

  test("with the layer off, the would-be API host falls through to the app", async () => {
    const f = await compatFixture({ compatApiHost: undefined, compatObjectsHost: undefined });
    expect((await onApi(f, "/api/v1/health")).status).toBe(200);
  });
});

describe("V4 signed URLs", () => {

  const put = (f: Fixture, url: string, body: string | Buffer, headers: Record<string, string> = {}) =>
    f.app.request(url, { method: "PUT", headers: { Host: API_HOST, "Content-Length": String(body.length), ...headers }, body: body as BodyInit });

  async function editor(overrides: Partial<Deps> = {}) {
    const f = await compatFixture(overrides);
    const keyFile = await keyFor(f, "editor");
    return { f, keyFile, headers: bearer(await accessToken(f, keyFile)) };
  }

  /** "small body", as gzip. */
  const SMALL_GZIP = Buffer.from("H4sIAAAAAAAA/yvOTczJUUjKT6kEACGClEcKAAAA", "base64");
  const SMALL_GZIP_HASH = "crc32c=R0zRag==,md5=KX5olY+nfj+YwmezcrdmxA==";
  const cms = { contentType: "application/geo+json", contentEncoding: "gzip" };
  const cmsHeaders = { "Content-Type": cms.contentType, "Content-Encoding": cms.contentEncoding };

  test("a signed PUT with an application's options (content type, Content-Encoding, extra query parameters) stores the bytes with the signed content type and encoding", async () => {
    const { f, keyFile, headers } = await editor();
    const res = await put(f, await signedUrl(keyFile, cms), SMALL_GZIP, cmsHeaders);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-goog-hash")).toBe(SMALL_GZIP_HASH);
    expect(res.headers.get("x-goog-generation")).toMatch(/^\d{16}$/);
    const got = await onApi(f, "/storage/v1/b/media/o/assets%2Fab%2Fsigned.txt", { headers });
    expect(await got.json()).toMatchObject({
      name: "assets/ab/signed.txt", contentType: "application/geo+json", contentEncoding: "gzip", size: String(SMALL_GZIP.length), md5Hash: SMALL_GZIP_HASH.split("md5=")[1],
    });
  });

  test("a body labelled gzip that is not gzip is 400 InvalidArgument, and neither a new object nor an overwrite lands", async () => {
    const { f, keyFile, headers } = await editor();
    const url = await signedUrl(keyFile, cms);
    const refused = await put(f, url, "small body", cmsHeaders);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("<Code>InvalidArgument</Code>");
    expect(await object(f, headers)).toBe(404);
    expect((await put(f, url, SMALL_GZIP, cmsHeaders)).status).toBe(200);
    expect((await put(f, url, "small body", cmsHeaders)).status).toBe(400);
    expect(await object(f, headers)).toMatchObject({ md5Hash: createHash("md5").update(SMALL_GZIP).digest("base64") });
  });

  test("a resumable upload labelled gzip is refused when its content is not gzip", async () => {
    const { f, headers } = await editor();
    const send = async (content: string | Buffer) => {
      const begun = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=resumable&name=assets%2Fab%2Fsigned.txt", {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ contentEncoding: "gzip" }),
      });
      const location = new URL(begun.headers.get("Location")!);
      return onApi(f, location.pathname + location.search, {
        method: "PUT", body: content as BodyInit,
        headers: { ...headers, "Content-Length": String(content.length), "Content-Range": `bytes 0-${content.length - 1}/${content.length}` },
      });
    };
    expect((await send("small body")).status).toBe(400);
    expect(await object(f, headers)).toBe(404);
    expect((await send(SMALL_GZIP)).status).toBe(200);
  });

  test("a changed content type is SignatureDoesNotMatch in the XML shape", async () => {
    const { f, keyFile } = await editor();
    const res = await put(f, await signedUrl(keyFile, cms), "x", { ...cmsHeaders, "Content-Type": "text/plain" });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("<Code>SignatureDoesNotMatch</Code>");
  });

  test("the URL writes only its own key, and only with its own method", async () => {
    const { f, keyFile } = await editor();
    const url = await signedUrl(keyFile, cms);
    expect((await put(f, url.replace("signed.txt", "other.txt"), "x", cmsHeaders)).status).toBe(403);
    const get = await f.app.request(url, { headers: { Host: API_HOST, ...cmsHeaders } });
    expect(get.status).toBe(403);
    expect(await get.text()).toContain("<Code>SignatureDoesNotMatch</Code>");
  });

  test("an expired URL is ExpiredToken 400", async () => {
    const { f, keyFile } = await editor();
    const res = await put(f, await signedUrl(keyFile, { ...cms, expires: 1, signedAt: Date.now() - 5_000 }), "x", cmsHeaders);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("<Code>ExpiredToken</Code>");
  });

  test("a URL of a revoked or an unknown credential gets the answer of a wrong signature", async () => {
    const { f, keyFile } = await editor();
    const url = await signedUrl(keyFile, cms);
    const answer = async (signed: string) => {
      const res = await put(f, signed, "x", cmsHeaders);
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    };
    const wrong = await answer(url.replace(/X-Goog-Signature=./, (v) => (v.endsWith("0") ? `${v.slice(0, -1)}1` : `${v.slice(0, -1)}0`)));
    expect(wrong).toMatchObject({ status: 403, body: expect.stringContaining("<Code>SignatureDoesNotMatch</Code>") });
    expect(await answer(await signedUrl({ ...keyFile, client_email: "nobody@storage.example.test" }, cms))).toEqual(wrong);
    await f.compat.revokeCredential("p1", keyFile.private_key_id as CredentialId, Date.now());
    expect(await answer(url)).toEqual(wrong);
  });

  test("a viewer's signed PUT is refused by the layer", async () => {
    const f = await compatFixture();
    const res = await put(f, await signedUrl(await keyFor(f, "viewer"), cms), "x", cmsHeaders);
    expect(res.status).toBe(403);
  });

  test("a PUT without Content-Length is 411", async () => {
    const { f, keyFile } = await editor();
    const res = await f.app.request(await signedUrl(keyFile), {
      method: "PUT", headers: { Host: API_HOST }, body: new Blob(["abc"]).stream(), duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(411);
  });

  test("with COMPAT_SIGNED_PATH_PREFIX, a URL rewritten under the prefix still writes the object", async () => {
    const { f, keyFile, headers } = await editor({ compatSignedPathPrefix: "/uploads" });
    const rewritten = new URL(await signedUrl(keyFile, cms));
    rewritten.pathname = `/uploads${rewritten.pathname}`;
    expect((await put(f, rewritten.toString(), SMALL_GZIP, cmsHeaders)).status).toBe(200);
    expect((await onApi(f, "/storage/v1/b/media/o/assets%2Fab%2Fsigned.txt", { headers })).status).toBe(200);
  });

  test("a bearer XML PUT writes the object too", async () => {
    const { f, headers } = await editor();
    const res = await put(f, `${API}/media/assets/ab/bearer.txt`, "abc", { ...headers, "Content-Type": "text/plain" });
    expect(res.status).toBe(200);
  });

  const md5Of = (text: string) => createHash("md5").update(text).digest("base64");
  const object = async (f: Fixture, headers: Record<string, string>, bucket = "media", key = "assets/ab/signed.txt") => {
    const res = await onApi(f, `/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}`, { headers });
    return res.status === 200 ? await res.json() as { size: string; md5Hash: string; metadata?: Record<string, string> } : res.status;
  };

  describe("signed write headers are enforced, as GCS does", () => {
    test("a body whose MD5 differs from the signed Content-MD5 is 400 BadDigest, and neither a new object nor an overwrite lands", async () => {
      const { f, keyFile, headers } = await editor();
      const url = await signedUrl(keyFile, { headers: { "content-md5": md5Of("the approved file") } });
      const evil = await put(f, url, "other bytes of another length", { "Content-MD5": md5Of("the approved file") });
      expect(evil.status).toBe(400);
      expect(await evil.text()).toContain("<Code>BadDigest</Code>");
      expect(await object(f, headers)).toBe(404);
      expect((await put(f, url, "the approved file", { "Content-MD5": md5Of("the approved file") })).status).toBe(200);
      expect((await put(f, url, "the approved filE", { "Content-MD5": md5Of("the approved file") })).status).toBe(400);
      expect(await object(f, headers)).toMatchObject({ md5Hash: md5Of("the approved file") });
    });

    test("a Content-MD5 that is not a base64 MD5 is 400 InvalidDigest", async () => {
      const { f, keyFile } = await editor();
      const res = await put(f, await signedUrl(keyFile, { headers: { "content-md5": "abc" } }), "x", { "Content-MD5": "abc" });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("<Code>InvalidDigest</Code>");
    });

    test.each([
      ["longer than", 400, "x".repeat(11), "EntityTooLarge"],
      ["shorter than", 400, "x", "EntityTooSmall"],
      ["inside", 200, "x".repeat(5), null],
    ])("a body %s the signed x-goog-content-length-range 2,10 answers %s", async (_, status, body, code) => {
      const { f, keyFile, headers } = await editor();
      const range = { "x-goog-content-length-range": "2,10" };
      const res = await put(f, await signedUrl(keyFile, { headers: range }), body, range);
      expect(res.status).toBe(status);
      if (code) expect(await res.text()).toContain(`<Code>${code}</Code>`);
      expect(await object(f, headers)).toEqual(code ? 404 : expect.objectContaining({ size: String(body.length) }));
    });

    test("a create-only URL (x-goog-if-generation-match: 0) writes once, then answers 412", async () => {
      const { f, keyFile, headers } = await editor();
      const createOnly = { "x-goog-if-generation-match": "0" };
      const url = await signedUrl(keyFile, { headers: createOnly });
      expect((await put(f, url, "first", createOnly)).status).toBe(200);
      const second = await put(f, url, "second", createOnly);
      expect(second.status).toBe(412);
      expect(await second.text()).toContain("<Code>PreconditionFailed</Code>");
      expect(await object(f, headers)).toMatchObject({ md5Hash: md5Of("first") });
    });

    test("signed x-goog-meta-* headers become the object's metadata", async () => {
      const { f, keyFile, headers } = await editor();
      const meta = { "x-goog-meta-owner": "alice", "x-goog-meta-source": "cms upload" };
      expect((await put(f, await signedUrl(keyFile, { headers: meta }), "hi", meta)).status).toBe(200);
      expect(await object(f, headers)).toMatchObject({ metadata: { owner: "alice", source: "cms upload" } });
    });

    test.each(["x-goog-if-generation-not-match", "x-goog-content-sha256"])("a URL that signs %s, which Serve does not apply, is 501 NotImplemented", async (name) => {
      const { f, keyFile, headers } = await editor();
      const signed = { [name]: "1" };
      const res = await put(f, await signedUrl(keyFile, { headers: signed }), "x", signed);
      expect(res.status).toBe(501);
      expect(await res.text()).toContain(`<Code>NotImplemented</Code><Message>Not implemented: signed ${name}.</Message>`);
      expect(await object(f, headers)).toBe(404);
    });
  });

  describe("a bearer XML PUT applies the same headers", () => {
    test.each<[string, number, Record<string, string>, string | null]>([
      ["a Content-MD5 of other bytes", 400, { "Content-MD5": md5Of("other") }, "BadDigest"],
      ["an x-goog-content-length-range it falls outside", 400, { "x-goog-content-length-range": "0,2" }, "EntityTooLarge"],
      ["x-goog-if-generation-match of an absent object's other generation", 412, { "x-goog-if-generation-match": "1" }, "PreconditionFailed"],
      ["x-goog-if-generation-not-match", 501, { "x-goog-if-generation-not-match": "1" }, "NotImplemented"],
      ["a matching Content-MD5 and x-goog-meta-owner", 200, { "Content-MD5": md5Of("abc"), "x-goog-meta-owner": "bob" }, null],
    ])("%s answers %s", async (_, status, extra, code) => {
      const { f, headers } = await editor();
      const res = await put(f, `${API}/media/assets/ab/signed.txt`, "abc", { ...headers, ...extra });
      expect(res.status).toBe(status);
      if (code) expect(await res.text()).toContain(`<Code>${code}</Code>`);
      expect(await object(f, headers)).toEqual(code ? 404 : expect.objectContaining({ metadata: { owner: "bob" } }));
    });
  });

  describe("COMPAT_SIGNED_PATH_PREFIX and a bucket named like its first segment", () => {
    async function uploadsBucket() {
      const f = await compatFixture({ compatSignedPathPrefix: "/uploads" });
      await f.compat.insertBucket({ name: "uploads" as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
      const { credential, keyFile } = await issueCredential({
        projectId: "p1", bucket: "uploads" as BucketName, role: "editor", label: null, createdBy: "u1", apiOrigin: API, now: Date.now(),
      });
      await f.compat.insertCredential(credential);
      const media = bearer(await accessToken(f, await keyFor(f, "editor")));
      return { f, keyFile, headers: bearer(await accessToken(f, keyFile)), media };
    }

    test("an unprefixed URL for that bucket writes there, and so does the same URL rewritten under the prefix", async () => {
      const { f, keyFile, headers } = await uploadsBucket();
      const url = new URL(await signedUrl(keyFile, { path: "/uploads/a/b.txt" }));
      expect((await put(f, url.toString(), "direct")).status).toBe(200);
      expect(await object(f, headers, "uploads", "a/b.txt")).toMatchObject({ md5Hash: md5Of("direct") });
      url.pathname = `/uploads${url.pathname}`;
      expect((await put(f, url.toString(), "prefixed")).status).toBe(200);
      expect(await object(f, headers, "uploads", "a/b.txt")).toMatchObject({ md5Hash: md5Of("prefixed") });
    });

    test("a URL is written only where it was signed for, never at the other reading of its path", async () => {
      const { f, keyFile, headers, media } = await uploadsBucket();
      const url = await signedUrl(keyFile, { path: "/uploads/media/x.txt" });
      expect((await put(f, url, "in uploads")).status).toBe(200);
      expect(await object(f, headers, "uploads", "media/x.txt")).toMatchObject({ md5Hash: md5Of("in uploads") });
      expect(await object(f, media, "media", "x.txt")).toBe(404);
    });
  });

  test("a virtual-hosted-style URL is 501 in the XML shape, naming the path style", async () => {
    const { f, keyFile } = await editor();
    const res = await f.app.request(`https://media.${API_HOST}/assets/ab/signed.txt${new URL(await signedUrl(keyFile, cms)).search}`, {
      method: "PUT", headers: { Host: `media.${API_HOST}`, "Content-Length": "1", ...cmsHeaders }, body: "x",
    });
    expect(res.status).toBe(501);
    expect(await res.text()).toContain(`<Code>NotImplemented</Code><Message>Not implemented: virtual-hosted-style URLs. Use path-style URLs on ${API_HOST}.</Message>`);
  });

  describe("browser CORS", () => {
    const ORIGIN = "https://cms.example.test";

    test("a preflight from a configured origin is allowed, and the PUT's response is readable", async () => {
      const { f, keyFile } = await editor({ credentialedOrigins: [ORIGIN] });
      const url = await signedUrl(keyFile, cms);
      const preflight = await f.app.request(url, {
        method: "OPTIONS",
        headers: { Host: API_HOST, Origin: ORIGIN, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "content-type,content-encoding" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
      expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("PUT");
      expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("content-type,content-encoding");
      const res = await put(f, url, SMALL_GZIP, { ...cmsHeaders, Origin: ORIGIN });
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
      const exposed = res.headers.get("Access-Control-Expose-Headers")!.split(", ");
      expect(exposed).toEqual(expect.arrayContaining([
        "ETag", "x-goog-generation", "x-goog-hash", "Content-Range", "Content-Length",
        "x-goog-stored-content-length", "x-goog-stored-content-encoding", "x-goog-metageneration",
      ]));
    });

    test("another origin gets no CORS headers", async () => {
      const { f, keyFile } = await editor({ credentialedOrigins: [ORIGIN] });
      const preflight = await f.app.request(await signedUrl(keyFile, cms), {
        method: "OPTIONS", headers: { Host: API_HOST, Origin: "https://evil.example", "Access-Control-Request-Method": "PUT" },
      });
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
    });
  });
});
