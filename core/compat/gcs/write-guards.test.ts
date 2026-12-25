// Writes that Serve refuses because it could not do what they ask, or because
// the caller may no longer ask it.
import { describe, expect, test } from "vitest";
import type { BucketName, ObjectKey } from "../model";
import { API, accessToken, bearer, compatFixture, keyFor, onApi, signedUrl, type Fixture } from "../../../adapters/memory/gcs-fixture";

const UPLOADS = "/upload/storage/v1/b/media/o";

async function setup() {
  const f = await compatFixture();
  const keyFile = await keyFor(f, "editor");
  return { f, keyFile, editor: bearer(await accessToken(f, keyFile)) };
}

function xmlPut(f: Fixture, headers: Record<string, string>, key: string, body: string) {
  return onApi(f, `/media/${key}`, {
    method: "PUT", headers: { "Content-Type": "text/plain", "Content-Length": String(body.length), ...headers }, body,
  });
}

const assetOf = async (f: Fixture, key: string) => {
  const binding = await f.compat.findBinding("media" as BucketName, key as ObjectKey);
  return binding && f.metadata.find(binding.assetId);
};

describe("a copy", () => {
  test.each(["x-goog-copy-source", "x-amz-copy-source"])("asked for with %s answers 501 and keeps the target", async (header) => {
    const { f, editor } = await setup();
    expect((await xmlPut(f, editor, "target.txt", "target")).status).toBe(200);
    expect((await xmlPut(f, editor, "source.txt", "source")).status).toBe(200);
    expect((await xmlPut(f, { ...editor, [header]: "/media/source.txt" }, "target.txt", "")).status).toBe(501);
    expect(await (await onApi(f, "/media/target.txt", { headers: editor })).text()).toBe("target");
  });
});

describe("a caller who may not write the bucket", () => {
  test.each([
    ["multipart", "multipart/related; boundary=b", "viewer", "media", 403],
    ["multipart", "multipart/related; boundary=b", "editor", "other", 404],
    ["resumable", "application/json", "viewer", "media", 403],
    ["resumable", "application/json", "editor", "other", 404],
  ] as const)(
    "is refused before the body of a %s upload is read (%s, %s of %s)", async (uploadType, contentType, role, bucket, status) => {
      const f = await compatFixture();
      const headers = bearer(await accessToken(f, await keyFor(f, role, bucket)));
      let read = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          read++;
          controller.enqueue(new Uint8Array(1024));
          if (read === 64) controller.close();
        },
      }, { highWaterMark: 0 });
      const res = await onApi(f, `${UPLOADS}?uploadType=${uploadType}&name=a.txt`, {
        method: "POST", headers: { ...headers, "Content-Type": contentType }, body, duplex: "half",
      } as RequestInit);
      expect([res.status, read]).toEqual([status, 0]);
    });
});

describe("the name of an object on a signed JSON upload", () => {
  const related = "multipart/related; boundary=b";
  const multipart = `--b\r\nContent-Type: application/json\r\n\r\n{"name":"body.txt"}\r\n--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--`;
  const uploads = [["resumable", "application/json", '{"name":"body.txt"}'], ["multipart", related, multipart]] as const;

  async function send(uploadType: string, contentType: string, body: string, query: string) {
    const { f, keyFile } = await setup();
    const url = await signedUrl(keyFile, { method: "POST", path: `${UPLOADS}?uploadType=${uploadType}${query}`, contentType });
    const res = await f.app.request(url, {
      method: "POST", headers: { Host: new URL(API).host, "Content-Type": contentType, "Content-Length": String(body.length) }, body,
    });
    return { f, res };
  }

  test.each(uploads)("is refused when only the body of a %s upload has it", async (...upload) => {
    const { f, res } = await send(...upload, "");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("sign the name query parameter");
    expect(await assetOf(f, "body.txt")).toBeNull();
  });

  test.each(uploads)("comes from the signed query of a %s upload", async (...upload) => {
    const { f, res } = await send(...upload, "&name=signed.txt");
    expect(res.status).toBe(200);
    expect(await assetOf(f, "body.txt")).toBeNull();
  });
});

describe("JSON upload metadata that is not an object", () => {
  test.each(["[]", '["acl"]', '[{"name":"a.txt"}]', "null", '"a.txt"', "1"].flatMap((metadata) => [["resumable", metadata], ["multipart", metadata]]))(
    "is refused in a %s upload: %s", async (uploadType, metadata) => {
      const { f, editor } = await setup();
      const [contentType, body] = uploadType === "resumable"
        ? ["application/json", metadata]
        : ["multipart/related; boundary=b", `--b\r\nContent-Type: application/json\r\n\r\n${metadata}\r\n--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--`];
      const res = await onApi(f, `${UPLOADS}?uploadType=${uploadType}&name=a.txt`, {
        method: "POST", headers: { ...editor, "Content-Type": contentType, "Content-Length": String(body.length) }, body,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Invalid object metadata.");
      expect(await assetOf(f, "a.txt")).toBeNull();
    });
});

describe("an ACL in a form Serve does not read, on a bucket that is public by default", () => {
  async function publicBucket() {
    const s = await setup();
    const bucket = s.f.compat.buckets.get("media")!;
    s.f.compat.buckets.set("media", { ...bucket, defaultObjectAccess: "public" });
    return s;
  }

  test.each([
    ["", { "x-amz-acl": "private" }],
    ["", { predefinedAcl: "private" }],
    ["?x-amz-acl=private", {}],
    ["?X-Goog-Acl=private", {}],
    ["?predefinedAcl=private", {}],
    ["?ACL=private", {}],
    ["?destinationPredefinedAcl=private", {}],
    ["", { destinationPredefinedAcl: "private" }],
    ["", { "x-amz-grant-read": "id=1" }],
    ["?x-amz-grant-read=id%3D1", {}],
  ] as const)("is refused on an XML PUT: %s %j", async (query, header) => {
    const { f, editor } = await publicBucket();
    expect((await xmlPut(f, { ...editor, ...header }, `a.txt${query}`, "a")).status).toBe(400);
    expect(await assetOf(f, "a.txt")).toBeNull();
  });

  const FORMS = [
    ["", { "x-goog-acl": "private" }],
    ["", { "x-amz-acl": "private" }],
    ["", { predefinedAcl: "private" }],
    ["&x-goog-acl=private", {}],
    ["&x-amz-acl=private", {}],
    ["&acl=private", {}],
    ["&ACL=private", {}],
    ["", { "x-amz-grant-read": "id=1" }],
    ["&x-amz-grant-full-control=id%3D1", {}],
    ["&predefinedacl=private", {}],
    ["&predefinedAcl=&predefinedacl=private", {}],
    ["&predefinedAcl=publicRead&predefinedacl=private", {}],
    ["&destinationpredefinedacl=private", {}],
    ["&predefinedAcl=publicRead&destinationPredefinedAcl=private", {}],
    ["", { destinationPredefinedAcl: "private" }],
  ] as const;

  const COPY_FORM = ["&destinationPredefinedAcl=private", {}] as const;

  test.each([...FORMS, COPY_FORM])("is refused on a JSON upload: %s %j", async (query, header) => {
    const { f, editor } = await publicBucket();
    const res = await onApi(f, `${UPLOADS}?uploadType=media&name=a.txt${query}`, {
      method: "POST", headers: { ...editor, "Content-Length": "1", ...header }, body: "a",
    });
    expect(res.status).toBe(400);
    expect(await assetOf(f, "a.txt")).toBeNull();
  });

  test.each([
    ["resumable", { predefinedAcl: "private" }],
    ["resumable", { destinationPredefinedAcl: "private" }],
    ["resumable", { ACL: [] }],
    ["multipart", { predefinedAcl: "private" }],
    ["multipart", { destinationPredefinedAcl: "private" }],
    ["multipart", { ACL: [] }],
  ])("is refused in the metadata of a %s upload: %j", async (uploadType, acl) => {
    const { f, editor } = await publicBucket();
    const resource = JSON.stringify({ name: "a.txt", ...acl });
    const [type, body] = uploadType === "resumable"
      ? ["application/json", resource]
      : ["multipart/related; boundary=b", `--b\r\nContent-Type: application/json\r\n\r\n${resource}\r\n--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--`];
    const res = await onApi(f, `${UPLOADS}?uploadType=${uploadType}`, {
      method: "POST", headers: { ...editor, "Content-Type": type, "Content-Length": String(body.length) }, body,
    });
    expect(res.status).toBe(400);
    expect(await assetOf(f, "a.txt")).toBeNull();
  });

  test.each([...FORMS, COPY_FORM, ["&predefinedAcl=private", {}]] as const)("is refused on a chunk, and the upload goes on without it: %s %j", async (query, header) => {
    const { f, editor } = await publicBucket();
    const begun = await onApi(f, `${UPLOADS}?uploadType=resumable&name=a.txt`, { method: "POST", headers: { ...editor, "Content-Type": "application/json" }, body: "{}" });
    const location = new URL(begun.headers.get("Location")!);
    const chunk = (extraQuery: string, extra: Record<string, string>) => onApi(f, `${location.pathname}${location.search}${extraQuery}`, {
      method: "PUT", headers: { ...editor, "Content-Length": "1", "Content-Range": "bytes 0-0/1", ...extra }, body: "a",
    });
    expect((await chunk(query, header)).status).toBe(400);
    expect(await assetOf(f, "a.txt")).toBeNull();
    expect((await chunk("", {})).status).toBe(200);
  });

  const COPIES = ["copyTo", "rewriteTo"].flatMap((verb) => FORMS.map(([query, header]) => [verb, query, header] as const));

  test.each(COPIES)("is refused on a %s: %s %j", async (verb, query, header) => {
    const { f, editor } = await publicBucket();
    expect((await xmlPut(f, editor, "a.txt", "a")).status).toBe(200);
    const copy = (extraQuery: string, extra: Record<string, string>) => onApi(f, `/storage/v1/b/media/o/a.txt/${verb}/b/media/o/b.txt?alt=json${extraQuery}`, {
      method: "POST", headers: { ...editor, ...extra },
    });
    expect((await copy(query, header)).status).toBe(400);
    expect(await assetOf(f, "b.txt")).toBeNull();
    expect((await copy("&destinationPredefinedAcl=private", {})).status).toBe(200);
    expect(await assetOf(f, "b.txt")).toMatchObject({ access: "restricted" });
  });

  const EDITS = ["PATCH", "PUT"].flatMap((method) => [
    ...FORMS.map(([query, header]) => [method, query, header, {}] as const),
    [method, "&destinationPredefinedAcl=private", {}, {}] as const,
    ...[{ predefinedAcl: "private" }, { ACL: [] }].map((acl) => [method, "", {}, acl] as const),
  ]);

  test.each(["PATCH", "PUT"])("is refused on a %s of the metadata when a name is given again with a value", async (method) => {
    const { f, editor } = await publicBucket();
    expect((await xmlPut(f, editor, "a.txt", "a")).status).toBe(200);
    const res = await onApi(f, "/storage/v1/b/media/o/a.txt?predefinedAcl=&predefinedAcl=private", {
      method, headers: { ...editor, "Content-Type": "application/json" },
      body: JSON.stringify({ contentType: (await assetOf(f, "a.txt"))!.contentType, metadata: { a: "1" } }),
    });
    expect(res.status).toBe(501);
  });

  test.each(EDITS)("is refused on a %s of the metadata: %s %j %j", async (method, query, header, acl) => {
    const { f, editor } = await publicBucket();
    expect((await xmlPut(f, editor, "a.txt", "a")).status).toBe(200);
    const res = await onApi(f, `/storage/v1/b/media/o/a.txt?alt=json${query}`, {
      method, headers: { ...editor, "Content-Type": "application/json", ...header }, body: JSON.stringify({ metadata: { a: "1" }, ...acl }),
    });
    expect(res.status).toBe(400);
    expect((await assetOf(f, "a.txt"))?.userMeta).not.toMatchObject({ a: "1" });
  });
});

describe("an ACL call whose body arrives late", () => {
  async function heldGrant(access: "public" | "restricted", meanwhile: (s: Awaited<ReturnType<typeof setup>>, assetId: string) => Promise<unknown>) {
    const s = await setup();
    expect((await xmlPut(s.f, s.editor, "a.txt", "a")).status).toBe(200);
    const { id } = (await assetOf(s.f, "a.txt"))!;
    await s.f.metadata.setProtection(id, { access });
    let reached!: () => void;
    const bodyWanted = new Promise<void>((resolve) => { reached = resolve; });
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reached();
        await meanwhile(s, id);
        controller.enqueue(new TextEncoder().encode('{"entity":"allUsers","role":"READER"}'));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const res = await onApi(s.f, "/storage/v1/b/media/o/a.txt/acl/allUsers", {
      method: "PUT", headers: { ...s.editor, "Content-Type": "application/json" }, body, duplex: "half",
    } as RequestInit);
    await bodyWanted;
    return { status: res.status, access: (await s.f.metadata.find(id))?.access };
  }

  test("changes nothing once the credential is revoked", async () => {
    const result = await heldGrant("restricted", async ({ f, keyFile }) => {
      const credential = (await f.compat.findCredentialByEmail(keyFile.client_email))!;
      await f.compat.revokeCredential(credential.projectId, credential.id, Date.now());
    });
    expect(result).toEqual({ status: 404, access: "restricted" });
  });

  test("answers 503 when a member restricted the object meanwhile", async () => {
    const result = await heldGrant("public", ({ f }, id) => f.metadata.setProtection(id, { access: "restricted" }));
    expect(result).toEqual({ status: 503, access: "restricted" });
  });

  test("applies when nothing changed", async () => {
    expect(await heldGrant("restricted", async () => {})).toEqual({ status: 200, access: "public" });
  });
});
