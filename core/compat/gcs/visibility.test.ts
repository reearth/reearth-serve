import { describe, expect, test } from "vitest";
import type { BucketName, CompatBucket, ObjectKey } from "../model";
import { accessToken, bearer, compatFixture, keyFor, multipart, onApi, signedUrl, API_HOST, type Fixture } from "../../../adapters/memory/gcs-fixture";

async function editor() {
  const f = await compatFixture();
  const keyFile = await keyFor(f, "editor");
  return { f, keyFile, headers: bearer(await accessToken(f, keyFile)) };
}

async function assetIdOf(f: Fixture, key: string): Promise<string> {
  const binding = await f.compat.findBinding("media" as BucketName, key as ObjectKey);
  if (binding?.kind !== "object") throw new Error(`no object at ${key}`);
  return binding.assetId;
}

async function anonymousStatus(f: Fixture, key: string): Promise<number> {
  const id = await assetIdOf(f, key);
  return (await f.app.request(`http://localhost/files/${id}/${key.split("/").pop()}`)).status;
}

function setDefault(f: Fixture, defaultObjectAccess: "public" | "restricted") {
  const bucket = f.compat.buckets.get("media")!;
  f.compat.buckets.set("media", { ...bucket, defaultObjectAccess } as CompatBucket);
}

function xmlPut(f: Fixture, headers: Record<string, string>, key: string, body = "private bytes", extra: Record<string, string> = {}) {
  return onApi(f, `/media/${key}`, {
    method: "PUT", headers: { ...headers, "Content-Type": "text/plain", "Content-Length": String(body.length), ...extra }, body,
  });
}

function multipartPost(f: Fixture, headers: Record<string, string>, resource: Record<string, unknown>, query = "") {
  const upload = multipart({ contentType: "text/plain", ...resource }, "private bytes");
  const name = encodeURIComponent(String(resource.name));
  return onApi(f, `/upload/storage/v1/b/media/o?alt=json&name=${name}&prettyPrint=false&projection=full&uploadType=multipart${query}`, {
    method: "POST", headers: { ...headers, ...upload.headers }, body: upload.body,
  });
}

describe("a new object written with no ACL is private, as in Cloud Storage", () => {
  test("XML PUT", async () => {
    const { f, headers } = await editor();
    expect((await xmlPut(f, headers, "assets/ab/x.txt")).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/x.txt")).toBe(401);
  });

  test("JSON multipart, the Go client's path under 16 MiB", async () => {
    const { f, headers } = await editor();
    expect((await multipartPost(f, headers, { name: "assets/ab/m.txt" })).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/m.txt")).toBe(401);
  });

  test("JSON media", async () => {
    const { f, headers } = await editor();
    const res = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=media&name=assets%2Fab%2Fd.txt", {
      method: "POST", headers: { ...headers, "Content-Type": "text/plain", "Content-Length": "13" }, body: "private bytes",
    });
    expect(res.status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/d.txt")).toBe(401);
  });

  test("resumable", async () => {
    const { f, headers } = await editor();
    const begun = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=resumable&name=assets%2Fab%2Fr.txt", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "X-Upload-Content-Type": "text/plain" },
      body: JSON.stringify({ name: "assets/ab/r.txt" }),
    });
    expect(begun.status).toBe(200);
    const session = new URL(begun.headers.get("Location")!);
    const done = await onApi(f, `${session.pathname}${session.search}`, {
      method: "PUT", headers: { ...headers, "Content-Range": "bytes 0-12/13" }, body: "private bytes",
    });
    expect(done.status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/r.txt")).toBe(401);
  });

  test("V4 signed PUT, the CMS browser upload", async () => {
    const { f, keyFile } = await editor();
    const url = await signedUrl(keyFile, { contentType: "text/plain" });
    const res = await f.app.request(url, {
      method: "PUT", headers: { Host: API_HOST, "Content-Type": "text/plain", "Content-Length": "13" }, body: "private bytes",
    });
    expect(res.status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/signed.txt")).toBe(401);
  });

  test("the service principal still reads its own private object through the API", async () => {
    const { f, headers } = await editor();
    await xmlPut(f, headers, "assets/ab/own.txt");
    const res = await onApi(f, "/media/assets/ab/own.txt", { headers });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("private bytes");
  });
});

describe("a public ACL on the write makes the object public", () => {
  test("predefinedAcl=publicRead on a JSON upload", async () => {
    const { f, headers } = await editor();
    expect((await multipartPost(f, headers, { name: "assets/ab/p.txt" }, "&predefinedAcl=publicRead")).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/p.txt")).toBe(200);
  });

  test("an allUsers READER entry in the object resource", async () => {
    const { f, headers } = await editor();
    const res = await multipartPost(f, headers, { name: "assets/ab/e.txt", acl: [{ entity: "allUsers", role: "READER" }] });
    expect(res.status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/e.txt")).toBe(200);
  });

  test("x-goog-acl: public-read on an XML PUT", async () => {
    const { f, headers } = await editor();
    expect((await xmlPut(f, headers, "assets/ab/h.txt", "public bytes", { "x-goog-acl": "public-read" })).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/h.txt")).toBe(200);
  });
});

describe("on a V4 signed PUT the issuer picks the ACL, not the holder of the URL", () => {
  function signedPut(f: Fixture, url: string, headers: Record<string, string> = {}) {
    return f.app.request(url, {
      method: "PUT", headers: { Host: API_HOST, "Content-Type": "text/plain", "Content-Length": "13", ...headers }, body: "private bytes",
    });
  }

  test("a signed x-goog-acl: public-read makes the object public", async () => {
    const { f, keyFile } = await editor();
    const url = await signedUrl(keyFile, { contentType: "text/plain", headers: { "x-goog-acl": "public-read" } });
    expect((await signedPut(f, url, { "x-goog-acl": "public-read" })).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/signed.txt")).toBe(200);
  });

  test("an unsigned x-goog-acl is refused and nothing is stored", async () => {
    const { f, keyFile } = await editor();
    const url = await signedUrl(keyFile, { contentType: "text/plain" });
    expect((await signedPut(f, url, { "x-goog-acl": "public-read" })).status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/signed.txt" as ObjectKey)).toBeNull();
  });
});

describe("x-goog-acl in the query string is refused, since Serve reads it only as a header", () => {
  test.each(["x-goog-acl=private", "X-Goog-Acl=public-read"])("a V4 signed PUT whose signed query has %s is 400 and stores nothing", async (query) => {
    const { f, keyFile } = await editor();
    setDefault(f, "public");
    const url = await signedUrl(keyFile, { contentType: "text/plain", path: `/media/assets/ab/signed.txt?${query}` });
    const res = await f.app.request(url, {
      method: "PUT", headers: { Host: API_HOST, "Content-Type": "text/plain", "Content-Length": "13" }, body: "private bytes",
    });
    expect(res.status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/signed.txt" as ObjectKey)).toBeNull();
  });

  test("a bearer XML PUT is 400 and stores nothing", async () => {
    const { f, headers } = await editor();
    const res = await onApi(f, "/media/assets/ab/q.txt?x-goog-acl=public-read", {
      method: "PUT", headers: { ...headers, "Content-Type": "text/plain", "Content-Length": "1" }, body: "x",
    });
    expect(res.status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/q.txt" as ObjectKey)).toBeNull();
  });

  test("a JSON multipart upload is 400 and stores nothing", async () => {
    const { f, headers } = await editor();
    const res = await multipartPost(f, headers, { name: "assets/ab/q.txt" }, "&x-goog-acl=private");
    expect(res.status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/q.txt" as ObjectKey)).toBeNull();
  });
});

describe("an ACL in the form the other API reads is refused, since ignoring it would apply the bucket default", () => {
  const uploads = "/upload/storage/v1/b/media/o?name=assets%2Fab%2Fw.txt&uploadType=";
  const KEY = "assets/ab/w.txt" as ObjectKey;

  test.each([
    ["media", "text/plain", "private bytes"],
    ["multipart", "multipart/related; boundary=b88f", multipart({ contentType: "text/plain" }, "private bytes").body],
    ["resumable", "application/json", "{}"],
  ])("a signed x-goog-acl: private header on a JSON %s upload is 400 and stores nothing", async (uploadType, contentType, body) => {
    const { f, keyFile } = await editor();
    setDefault(f, "public");
    const url = await signedUrl(keyFile, { method: "POST", path: `${uploads}${uploadType}`, contentType, headers: { "x-goog-acl": "private" } });
    const res = await f.app.request(url, {
      method: "POST", headers: { Host: API_HOST, "Content-Type": contentType, "Content-Length": String(body.length), "x-goog-acl": "private" }, body,
    });
    expect(res.status).toBe(400);
    expect(f.compat.uploads.size).toBe(0);
    expect(await f.compat.findBinding("media" as BucketName, KEY)).toBeNull();
  });

  test("an x-goog-acl header on a bearer JSON upload is 400 and stores nothing", async () => {
    const { f, headers } = await editor();
    setDefault(f, "public");
    const res = await multipartPost(f, { ...headers, "x-goog-acl": "private" }, { name: KEY });
    expect(res.status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, KEY)).toBeNull();
  });

  test("predefinedAcl on a bearer XML PUT is 400 and stores nothing", async () => {
    const { f, headers } = await editor();
    setDefault(f, "public");
    expect((await xmlPut(f, headers, `${KEY}?predefinedAcl=private`)).status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, KEY)).toBeNull();
  });

  test("predefinedAcl in the signed query of an XML PUT is 400 and stores nothing", async () => {
    const { f, keyFile } = await editor();
    setDefault(f, "public");
    const url = await signedUrl(keyFile, { contentType: "text/plain", path: `/media/${KEY}?predefinedAcl=private` });
    const res = await f.app.request(url, {
      method: "PUT", headers: { Host: API_HOST, "Content-Type": "text/plain", "Content-Length": "13" }, body: "private bytes",
    });
    expect(res.status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, KEY)).toBeNull();
  });
});

describe("on a V4 signed JSON upload the body cannot choose the ACL, because the signature does not cover it", () => {
  const multipartPath = "/upload/storage/v1/b/media/o?uploadType=multipart&name=assets%2Fab%2Fsj.txt";
  const related = "multipart/related; boundary=b88f";

  async function signedMultipart(f: Fixture, url: string, resource: Record<string, unknown>) {
    const up = multipart({ contentType: "text/plain", ...resource }, "private bytes");
    return f.app.request(url, { method: "POST", headers: { Host: API_HOST, ...up.headers }, body: up.body });
  }

  test.each([
    [[{ entity: "allUsers", role: "READER" }]],
    [[]],
  ])("a multipart body acl %j is 400 and stores nothing", async (acl) => {
    const { f, keyFile } = await editor();
    const url = await signedUrl(keyFile, { method: "POST", path: multipartPath, contentType: related });
    const res = await signedMultipart(f, url, { acl });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 400 } });
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/sj.txt" as ObjectKey)).toBeNull();
  });

  test("a resumable begin body acl is 400 and opens no session", async () => {
    const { f, keyFile } = await editor();
    const path = "/upload/storage/v1/b/media/o?uploadType=resumable&name=assets%2Fab%2Fsr.txt";
    const url = await signedUrl(keyFile, { method: "POST", path, contentType: "application/json" });
    const res = await f.app.request(url, {
      method: "POST", headers: { Host: API_HOST, "Content-Type": "application/json" },
      body: JSON.stringify({ acl: [{ entity: "allUsers", role: "READER" }] }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
    expect(f.compat.uploads.size).toBe(0);
  });

  test("a signed predefinedAcl=publicRead still makes the object public, and no acl leaves it private", async () => {
    const { f, keyFile } = await editor();
    const pub = await signedUrl(keyFile, { method: "POST", path: `${multipartPath}&predefinedAcl=publicRead`, contentType: related });
    expect((await signedMultipart(f, pub, {})).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/sj.txt")).toBe(200);
    const plain = await signedUrl(keyFile, {
      method: "POST", path: multipartPath.replace("sj.txt", "sk.txt"), contentType: related,
    });
    expect((await signedMultipart(f, plain, { name: "assets/ab/sk.txt" })).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/sk.txt")).toBe(401);
  });
});

describe("a repeated predefinedAcl is refused", () => {
  test.each(["publicRead&predefinedAcl=private", "private&predefinedAcl=private"])("predefinedAcl=%s", async (query) => {
    const { f, headers } = await editor();
    const res = await multipartPost(f, headers, { name: "assets/ab/rep.txt" }, `&predefinedAcl=${query}`);
    expect(res.status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/rep.txt" as ObjectKey)).toBeNull();
  });

  test("on a media upload too", async () => {
    const { f, headers } = await editor();
    const res = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=media&name=assets%2Fab%2Frep.txt&predefinedAcl=publicRead&predefinedAcl=publicRead", {
      method: "POST", headers: { ...headers, "Content-Type": "text/plain", "Content-Length": "1" }, body: "x",
    });
    expect(res.status).toBe(400);
  });
});

describe("an ACL the layer cannot honour is refused before anything is stored", () => {
  test.each(["authenticatedRead", "publicReadWrite", "bogus"])("predefinedAcl=%s", async (acl) => {
    const { f, headers } = await editor();
    const res = await multipartPost(f, headers, { name: "assets/ab/n.txt" }, `&predefinedAcl=${acl}`);
    expect(res.status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/n.txt" as ObjectKey)).toBeNull();
  });

  test.each([
    [[{ entity: "allAuthenticatedUsers", role: "READER" }]],
    [[{ entity: "allUsers", role: "OWNER" }]],
    [[{ entity: "user-someone@example.com", role: "READER" }]],
    [[{ entity: "project-owners-123", role: "OWNER" }]],
    ["not a list"],
  ])("acl %j in the object resource", async (acl) => {
    const { f, headers } = await editor();
    const res = await multipartPost(f, headers, { name: "assets/ab/n.txt", acl });
    expect(res.status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/n.txt" as ObjectKey)).toBeNull();
  });

  test.each(["authenticated-read", "public-read-write", "bogus"])("x-goog-acl: %s", async (acl) => {
    const { f, headers } = await editor();
    expect((await xmlPut(f, headers, "assets/ab/n.txt", "x", { "x-goog-acl": acl })).status).toBe(400);
    expect(await f.compat.findBinding("media" as BucketName, "assets/ab/n.txt" as ObjectKey)).toBeNull();
  });
});

describe("a new version keeps the access the asset already has", () => {
  test("a restricted asset stays restricted", async () => {
    const { f, headers } = await editor();
    await xmlPut(f, headers, "assets/ab/v.txt");
    const id = await assetIdOf(f, "assets/ab/v.txt");
    await f.metadata.setProtection(id, { access: "restricted" });
    expect((await xmlPut(f, headers, "assets/ab/v.txt", "second bytes")).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/v.txt")).toBe(401);
  });

  test("a new version whose ACL names the current mode is accepted", async () => {
    const { f, headers } = await editor();
    await xmlPut(f, headers, "assets/ab/v.txt");
    const id = await assetIdOf(f, "assets/ab/v.txt");
    await f.metadata.setProtection(id, { access: "restricted" });
    expect((await xmlPut(f, headers, "assets/ab/v.txt", "second bytes", { "x-goog-acl": "private" })).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/v.txt")).toBe(401);
  });

  test("a new version whose ACL contradicts the current mode is 400 and stores no version", async () => {
    const { f, headers } = await editor();
    await xmlPut(f, headers, "assets/ab/v.txt");
    const id = await assetIdOf(f, "assets/ab/v.txt");
    await f.metadata.setProtection(id, { access: "restricted" });
    const versions = () => [...f.versions.versions.values()].filter((v) => v.assetId === id).length;
    const before = versions();
    expect((await xmlPut(f, headers, "assets/ab/v.txt", "second bytes", { "x-goog-acl": "public-read" })).status).toBe(400);
    expect(versions()).toBe(before);
    expect(await anonymousStatus(f, "assets/ab/v.txt")).toBe(401);
  });

  test("a resumable upload whose ACL contradicts the existing object's mode is refused when it begins", async () => {
    const { f, headers } = await editor();
    await xmlPut(f, headers, "assets/ab/v.txt");
    const res = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=resumable&name=assets%2Fab%2Fv.txt&predefinedAcl=publicRead", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ name: "assets/ab/v.txt" }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
  });

  test("a public asset stays public, even when the new version sends no ACL", async () => {
    const { f, headers } = await editor();
    await xmlPut(f, headers, "assets/ab/w.txt", "first bytes", { "x-goog-acl": "public-read" });
    const id = await assetIdOf(f, "assets/ab/w.txt");
    await f.metadata.setProtection(id, { access: "public" });
    expect((await xmlPut(f, headers, "assets/ab/w.txt", "second bytes")).status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/w.txt")).toBe(200);
  });
});

describe("a failed generation precondition answers 412 even when the write names a contradicting ACL", () => {
  async function restricted() {
    const { f, headers } = await editor();
    const first = await multipartPost(f, headers, { name: "assets/ab/g.txt" });
    expect(first.status).toBe(200);
    const stale = Number(((await first.json()) as { generation: string }).generation);
    expect((await multipartPost(f, headers, { name: "assets/ab/g.txt" })).status).toBe(200);
    const id = await assetIdOf(f, "assets/ab/g.txt");
    const versions = () => [...f.versions.versions.values()].filter((v) => v.assetId === id).length;
    return { f, headers, stale, versions, before: versions() };
  }

  test("XML PUT with x-goog-if-generation-match: 0 and x-goog-acl: public-read", async () => {
    const { f, headers, versions, before } = await restricted();
    const res = await xmlPut(f, headers, "assets/ab/g.txt", "third bytes", { "x-goog-if-generation-match": "0", "x-goog-acl": "public-read" });
    expect(res.status).toBe(412);
    expect(await res.text()).toContain("<Code>PreconditionFailed</Code>");
    expect(versions()).toBe(before);
    expect(await anonymousStatus(f, "assets/ab/g.txt")).toBe(401);
  });

  test.each([
    ["ifGenerationMatch=0", () => 0],
    ["a stale ifGenerationMatch", (stale: number) => stale],
  ])("JSON multipart with %s and predefinedAcl=publicRead", async (_, generation) => {
    const { f, headers, stale, versions, before } = await restricted();
    const res = await multipartPost(f, headers, { name: "assets/ab/g.txt" }, `&ifGenerationMatch=${generation(stale)}&predefinedAcl=publicRead`);
    expect(res.status).toBe(412);
    expect(await res.json()).toMatchObject({ error: { code: 412, errors: [{ reason: "conditionNotMet" }] } });
    expect(versions()).toBe(before);
    expect(await anonymousStatus(f, "assets/ab/g.txt")).toBe(401);
  });

  test.each([
    ["ifGenerationMatch=0", () => 0],
    ["a stale ifGenerationMatch", (stale: number) => stale],
  ])("resumable begin with %s and predefinedAcl=publicRead", async (_, generation) => {
    const { f, headers, stale } = await restricted();
    const res = await onApi(f, `/upload/storage/v1/b/media/o?uploadType=resumable&name=assets%2Fab%2Fg.txt&ifGenerationMatch=${generation(stale)}&predefinedAcl=publicRead`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ name: "assets/ab/g.txt" }),
    });
    expect(res.status).toBe(412);
    expect(res.headers.get("Location")).toBeNull();
    expect(f.compat.uploads.size).toBe(0);
  });
});

describe("a bucket whose default is public", () => {
  test("makes a write with no ACL public, and an explicit ACL still decides", async () => {
    const { f, headers } = await editor();
    setDefault(f, "public");
    await xmlPut(f, headers, "assets/ab/none.txt");
    await xmlPut(f, headers, "assets/ab/pub.txt", "bytes", { "x-goog-acl": "public-read" });
    await xmlPut(f, headers, "assets/ab/priv.txt", "bytes", { "x-goog-acl": "private" });
    await multipartPost(f, headers, { name: "assets/ab/pp.txt" }, "&predefinedAcl=projectPrivate");
    expect(await anonymousStatus(f, "assets/ab/none.txt")).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/pub.txt")).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/priv.txt")).toBe(401);
    expect(await anonymousStatus(f, "assets/ab/pp.txt")).toBe(401);
    expect((await xmlPut(f, headers, "assets/ab/bad.txt", "bytes", { "x-goog-acl": "authenticated-read" })).status).toBe(400);
  });

  test("lets one object be restricted afterwards, as deleting allUsers from its ACL would", async () => {
    const { f, headers } = await editor();
    setDefault(f, "public");
    await xmlPut(f, headers, "assets/ab/x.txt");
    await f.metadata.setProtection(await assetIdOf(f, "assets/ab/x.txt"), { access: "restricted" });
    expect(await anonymousStatus(f, "assets/ab/x.txt")).toBe(401);
  });

  test("applies to objects written after the change only", async () => {
    const { f, headers } = await editor();
    await xmlPut(f, headers, "assets/ab/before.txt");
    setDefault(f, "public");
    await xmlPut(f, headers, "assets/ab/after.txt");
    expect(await anonymousStatus(f, "assets/ab/before.txt")).toBe(401);
    expect(await anonymousStatus(f, "assets/ab/after.txt")).toBe(200);
    setDefault(f, "restricted");
    expect(await anonymousStatus(f, "assets/ab/after.txt")).toBe(200);
  });

  test("a resumable upload takes the default the bucket has when its object is created", async () => {
    const { f, headers } = await editor();
    const begun = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=resumable&name=assets%2Fab%2Fr.txt", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ name: "assets/ab/r.txt" }),
    });
    setDefault(f, "public");
    const session = new URL(begun.headers.get("Location")!);
    const done = await onApi(f, `${session.pathname}${session.search}`, {
      method: "PUT", headers: { ...headers, "Content-Range": "bytes 0-12/13" }, body: "private bytes",
    });
    expect(done.status).toBe(200);
    expect(await anonymousStatus(f, "assets/ab/r.txt")).toBe(200);
  });
});
