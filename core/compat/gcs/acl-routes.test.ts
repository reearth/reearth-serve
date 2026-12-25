import { describe, expect, test } from "vitest";
import { protect } from "../../../adapters/memory/fixture";
import type { BucketName, CredentialId, ObjectKey } from "../model";
import { API, accessToken, bearer, compatFixture, keyFor, onApi, signedUrl, type Fixture } from "../../../adapters/memory/gcs-fixture";

const KEY = "assets/ab/cdef/a.png";
const ESCAPED = encodeURIComponent(KEY);
const ACL = `/storage/v1/b/media/o/${ESCAPED}/acl`;
const GO_QUERY = "?alt=json&prettyPrint=false";

type Access = "public" | "restricted";

async function seeded(access: Access, key = KEY) {
  const f = await compatFixture();
  const editor = bearer(await accessToken(f, await keyFor(f, "editor")));
  const put = await onApi(f, `/media/${key.split("/").map(encodeURIComponent).join("/")}`, {
    method: "PUT", headers: { ...editor, "Content-Type": "image/png", "Content-Length": "3" }, body: "png",
  });
  expect(put.status).toBe(200);
  const binding = await f.compat.findBinding("media" as BucketName, key as ObjectKey);
  const id = binding?.kind === "object" ? binding.assetId : "";
  await f.metadata.setProtection(id, { access });
  return { f, id, editor };
}

const accessOf = async (f: Fixture, id: string) => (await f.metadata.find(id))?.access;

const json = (body: unknown) => ({ "Content-Type": "application/json", body: JSON.stringify(body) });

function call(f: Fixture, auth: Record<string, string>, method: string, path: string, body?: unknown) {
  const { body: text, ...type } = body === undefined ? { body: undefined } : json(body);
  return onApi(f, `${path}${GO_QUERY}`, { method, headers: { ...auth, ...type }, body: text });
}

const setAllUsers = (f: Fixture, auth: Record<string, string>) =>
  call(f, auth, "PUT", `${ACL}/allUsers`, { bucket: "media", entity: "allUsers", role: "READER" });

const deleteAllUsers = (f: Fixture, auth: Record<string, string>) => call(f, auth, "DELETE", `${ACL}/allUsers`);

async function generationOf(f: Fixture, auth: Record<string, string>): Promise<string> {
  const res = await onApi(f, `/storage/v1/b/media/o/${ESCAPED}`, { headers: auth });
  return ((await res.json()) as { generation: string }).generation;
}

function entryFor(generation: string, etag: string) {
  return {
    kind: "storage#objectAccessControl",
    id: `media/${KEY}/${generation}/allUsers`,
    selfLink: `${API}/storage/v1/b/media/o/${ESCAPED}/acl/allUsers`,
    bucket: "media",
    object: KEY,
    generation,
    entity: "allUsers",
    role: "READER",
    etag,
  };
}

describe("objectAccessControls for allUsers", () => {
  test("PUT allUsers READER, as the Go client's ACL().Set sends it, makes a restricted object public and answers the entry", async () => {
    const { f, id, editor } = await seeded("restricted");
    const res = await setAllUsers(f, editor);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(entryFor(await generationOf(f, editor), id));
    expect(await accessOf(f, id)).toBe("public");
  });

  test("DELETE allUsers makes a public object restricted and answers 204", async () => {
    const { f, id, editor } = await seeded("public");
    const res = await deleteAllUsers(f, editor);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test("set and delete are idempotent: a repeat answers the same and leaves the mode where the first left it", async () => {
    const { f, id, editor } = await seeded("restricted");
    expect((await setAllUsers(f, editor)).status).toBe(200);
    expect((await setAllUsers(f, editor)).status).toBe(200);
    expect(await accessOf(f, id)).toBe("public");
    expect((await deleteAllUsers(f, editor)).status).toBe(204);
    expect((await deleteAllUsers(f, editor)).status).toBe(204);
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test("POST acl with entity allUsers grants like PUT", async () => {
    const { f, id, editor } = await seeded("restricted");
    const res = await call(f, editor, "POST", ACL, { entity: "allUsers", role: "READER" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(entryFor(await generationOf(f, editor), id));
    expect(await accessOf(f, id)).toBe("public");
  });

  test("PATCH updates an existing allUsers entry and never creates one", async () => {
    const pub = await seeded("public");
    const patched = await call(pub.f, pub.editor, "PATCH", `${ACL}/allUsers`, { role: "READER" });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toEqual(entryFor(await generationOf(pub.f, pub.editor), pub.id));

    const res = await seeded("restricted");
    const refused = await call(res.f, res.editor, "PATCH", `${ACL}/allUsers`, { role: "READER" });
    expect(refused.status).toBe(404);
    expect(await accessOf(res.f, res.id)).toBe("restricted");
  });

  test("GET and list report the allUsers entry exactly when the object is public, to a viewer too", async () => {
    const { f, id, editor } = await seeded("public");
    const viewer = bearer(await accessToken(f, await keyFor(f, "viewer")));
    const entry = entryFor(await generationOf(f, editor), id);
    const got = await call(f, viewer, "GET", `${ACL}/allUsers`);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(entry);
    const listed = await call(f, viewer, "GET", ACL);
    expect(await listed.json()).toEqual({ kind: "storage#objectAccessControls", items: [entry] });

    await f.metadata.setProtection(id, { access: "restricted" });
    expect((await call(f, viewer, "GET", `${ACL}/allUsers`)).status).toBe(404);
    expect(await (await call(f, viewer, "GET", ACL)).json()).toEqual({ kind: "storage#objectAccessControls", items: [] });
  });

  test("an object with no stored mode is public under ADR-014 and lists the entry", async () => {
    const { f, id, editor } = await seeded("public");
    const asset = (await f.metadata.find(id))!;
    const { access: _, ...unset } = asset;
    await f.metadata.save(unset);
    expect((await call(f, editor, "GET", `${ACL}/allUsers`)).status).toBe(200);
  });
});

describe("what the ACL routes refuse", () => {
  test.each([
    ["user-a@example.com"], ["group-g@example.com"], ["allAuthenticatedUsers"], ["project-owners-123"], ["domain-example.com"], ["allusers"],
  ])("entity %s answers 501 on every route and changes nothing", async (entity) => {
    const { f, id, editor } = await seeded("restricted");
    const path = `${ACL}/${encodeURIComponent(entity)}`;
    for (const [method, body] of [
      ["GET", undefined], ["PUT", { entity, role: "READER" }], ["PATCH", { role: "READER" }], ["DELETE", undefined],
    ] as const) {
      const res = await call(f, editor, method, path, body);
      expect(res.status).toBe(501);
      expect(await res.json()).toMatchObject({ error: { code: 501, errors: [{ reason: "notImplemented" }] } });
    }
    expect((await call(f, editor, "POST", ACL, { entity, role: "READER" })).status).toBe(501);
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test.each(["OWNER", "WRITER"])("allUsers with role %s answers 501 and does not make the object public", async (role) => {
    const { f, id, editor } = await seeded("restricted");
    expect((await call(f, editor, "PUT", `${ACL}/allUsers`, { entity: "allUsers", role })).status).toBe(501);
    expect((await call(f, editor, "POST", ACL, { entity: "allUsers", role })).status).toBe(501);
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test.each([
    ["a role that is no GCS role", { entity: "allUsers", role: "reader" }],
    ["no role", { entity: "allUsers" }],
    ["a body entity that differs from the path", { entity: "allAuthenticatedUsers", role: "READER" }],
    ["a body bucket that differs from the path", { bucket: "other", entity: "allUsers", role: "READER" }],
    ["a body that is not an object", ["allUsers"]],
  ])("PUT with %s answers 400 and changes nothing", async (_, body) => {
    const { f, id, editor } = await seeded("restricted");
    expect((await call(f, editor, "PUT", `${ACL}/allUsers`, body)).status).toBe(400);
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test("a PUT body that is not JSON answers 400", async () => {
    const { f, id, editor } = await seeded("restricted");
    const res = await onApi(f, `${ACL}/allUsers`, { method: "PUT", headers: { ...editor, "Content-Type": "application/json" }, body: "{" });
    expect(res.status).toBe(400);
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test("POST without an entity answers 400", async () => {
    const { f, editor } = await seeded("restricted");
    expect((await call(f, editor, "POST", ACL, { role: "READER" })).status).toBe(400);
  });

  test.each(["generation", "ifGenerationMatch", "ifGenerationNotMatch", "ifMetagenerationMatch", "ifMetagenerationNotMatch"])(
    "%s on an ACL call answers 501 rather than being ignored",
    async (name) => {
      const { f, id, editor } = await seeded("restricted");
      const gen = await generationOf(f, editor);
      const res = await onApi(f, `${ACL}/allUsers${GO_QUERY}&${name}=${gen}`, {
        method: "PUT", headers: editor, ...json({ entity: "allUsers", role: "READER" }),
      });
      expect(res.status).toBe(501);
      expect((await onApi(f, `${ACL}/allUsers?${name}=${gen}`, { method: "DELETE", headers: editor })).status).toBe(501);
      expect((await onApi(f, `${ACL}?${name}=${gen}`, { headers: editor })).status).toBe(501);
      expect(await accessOf(f, id)).toBe("restricted");
    },
  );

  test.each([
    "generation=&generation=GEN", "ifGenerationMatch=&ifGenerationMatch=999999", "ifMetagenerationMatch=&ifMetagenerationMatch=7",
    "generation=", "ifGenerationNotMatch=", "ifMetagenerationNotMatch=&ifMetagenerationNotMatch=",
  ])("?%s answers 501 on every ACL route however its values are spelled", async (template) => {
    const { f, id, editor } = await seeded("restricted");
    const query = template.replace("GEN", await generationOf(f, editor));
    const entry = { entity: "allUsers", role: "READER" };
    for (const [method, path, body] of [
      ["PUT", `${ACL}/allUsers`, entry], ["POST", ACL, entry], ["PATCH", `${ACL}/allUsers`, { role: "READER" }],
      ["DELETE", `${ACL}/allUsers`], ["GET", `${ACL}/allUsers`], ["GET", ACL],
    ] as [string, string, unknown?][]) {
      const res = await onApi(f, `${path}?${query}`, {
        method, headers: { ...editor, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status).toBe(501);
    }
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test("a password object is never flipped: set answers 409, delete answers 204 and keeps the password, and reads show no entry", async () => {
    const { f, id, editor } = await seeded("restricted");
    await protect(f.metadata, id, "pw");
    const set = await setAllUsers(f, editor);
    expect(set.status).toBe(409);
    expect(await set.json()).toMatchObject({ error: { code: 409, errors: [{ reason: "conflict" }] } });
    expect((await call(f, editor, "POST", ACL, { entity: "allUsers", role: "READER" })).status).toBe(409);
    expect((await call(f, editor, "PATCH", `${ACL}/allUsers`, { role: "READER" })).status).toBe(404);
    expect((await deleteAllUsers(f, editor)).status).toBe(204);
    expect(await accessOf(f, id)).toBe("password");
    expect(await f.metadata.findProtection(id)).not.toBeNull();
    expect((await call(f, editor, "GET", `${ACL}/allUsers`)).status).toBe(404);
    expect(await (await call(f, editor, "GET", ACL)).json()).toEqual({ kind: "storage#objectAccessControls", items: [] });
  });
});

describe("the XML API's object subresources", () => {
  test.each([
    ["?acl", false], ["?acl=", false], ["?uploadId=u&partNumber=1", false], ["?retention", false], ["?legalHold", false],
    ["?encryption", false], ["?compose", false], ["?upload_id=abc", false],
    ["", true], ["?userProject=p", true],
  ] as [string, boolean][])("a PUT with %s writes the object: %s", async (query, writes) => {
    const { f, id, editor } = await seeded("restricted");
    const body = "<AccessControlList/>";
    const res = await onApi(f, `/media/${KEY}${query}`, {
      method: "PUT", headers: { ...editor, "Content-Type": "application/xml", "Content-Length": String(body.length) }, body,
    });
    expect(res.status).toBe(writes ? 200 : 501);
    const read = await onApi(f, `/media/${KEY}`, { headers: editor });
    expect(await read.text()).toBe(writes ? body : "png");
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test("the resumable upload_id flow on /upload/storage/v1 still takes chunks", async () => {
    const { f, editor } = await seeded("restricted");
    const begun = await onApi(f, "/upload/storage/v1/b/media/o?uploadType=resumable&name=r.bin", {
      method: "POST", headers: { ...editor, "Content-Type": "application/json" }, body: JSON.stringify({ name: "r.bin" }),
    });
    expect(begun.status).toBe(200);
    const location = new URL(begun.headers.get("Location")!);
    const chunk = await onApi(f, `${location.pathname}${location.search}`, {
      method: "PUT", headers: { ...editor, "Content-Range": "bytes 0-2/3", "Content-Length": "3" }, body: "abc",
    });
    expect(chunk.status).toBe(200);
    expect(await chunk.json()).toMatchObject({ name: "r.bin", size: "3" });
  });
});

describe("who may reach the ACL routes", () => {
  const routes: [string, string, unknown?][] = [
    ["GET", `${ACL}/allUsers`],
    ["GET", ACL],
    ["PUT", `${ACL}/allUsers`, { entity: "allUsers", role: "READER" }],
    ["PATCH", `${ACL}/allUsers`, { role: "READER" }],
    ["POST", ACL, { entity: "allUsers", role: "READER" }],
    ["DELETE", `${ACL}/allUsers`],
  ];

  test("every route answers 401 without a credential", async () => {
    const { f, id } = await seeded("restricted");
    for (const [method, path, body] of routes) {
      const res = await call(f, {}, method, path, body);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="storage"');
    }
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test("a viewer credential, which lacks update_asset, gets 403 on every write and the mode stays", async () => {
    const { f, id } = await seeded("restricted");
    const viewer = bearer(await accessToken(f, await keyFor(f, "viewer")));
    for (const [method, path, body] of routes.filter(([method]) => method !== "GET")) {
      expect((await call(f, viewer, method, path, body)).status).toBe(403);
    }
    await f.metadata.setProtection(id, { access: "public" });
    expect((await deleteAllUsers(f, viewer)).status).toBe(403);
    expect(await accessOf(f, id)).toBe("public");
  });

  const refusable: [string, string, string, unknown?][] = [
    ["a body that is not JSON", "PUT", `${ACL}/allUsers`, "{"],
    ["a role that is no GCS role", "PUT", `${ACL}/allUsers`, { entity: "allUsers", role: "reader" }],
    ["role OWNER", "POST", ACL, { entity: "allUsers", role: "OWNER" }],
    ["another entity in the body", "POST", ACL, { entity: "user-a@example.com", role: "READER" }],
    ["another entity in the path", "PUT", `${ACL}/allAuthenticatedUsers`, { role: "READER" }],
    ["another entity on DELETE", "DELETE", `${ACL}/user-a@example.com`],
    ["a generation", "PUT", `${ACL}/allUsers?generation=1&ifMetagenerationMatch=1`, { entity: "allUsers", role: "READER" }],
  ];

  const send = (f: Fixture, auth: Record<string, string>, method: string, path: string, body?: unknown) =>
    onApi(f, path, {
      method, headers: { ...auth, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });

  test.each(refusable)("a viewer sending %s gets 403, never the refusal the body or path would earn", async (_, method, path, body) => {
    const { f, id } = await seeded("restricted");
    const viewer = bearer(await accessToken(f, await keyFor(f, "viewer")));
    expect((await send(f, viewer, method, path, body)).status).toBe(403);
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test.each(refusable)("an editor of another bucket sending %s gets the unknown-bucket 404", async (_, method, path, body) => {
    const { f } = await seeded("restricted");
    const other = bearer(await accessToken(f, await keyFor(f, "editor", "other")));
    const res = await send(f, other, method, path, body);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { message: "The specified bucket does not exist." } });
  });

  test.each(refusable)("an editor sending %s for a missing key gets 404", async (_, method, path, body) => {
    const { f, editor } = await seeded("restricted");
    expect((await send(f, editor, method, path.replace(ESCAPED, encodeURIComponent("assets/zz/none.png")), body)).status).toBe(404);
  });

  test("a bucket outside the credential's grant reads as unknown, the same 404 as a bucket that does not exist", async () => {
    const { f, id } = await seeded("restricted");
    const otherBucket = bearer(await accessToken(f, await keyFor(f, "editor", "other")));
    const unknown = await (await call(f, otherBucket, "PUT", `/storage/v1/b/nope/o/${ESCAPED}/acl/allUsers`, { entity: "allUsers", role: "READER" })).json();
    for (const [method, path, body] of routes) {
      const res = await call(f, otherBucket, method, path, body);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(unknown);
    }
    expect(await accessOf(f, id)).toBe("restricted");
  });

  test("a revoked credential's token stops at once", async () => {
    const { f, id } = await seeded("restricted");
    const keyFile = await keyFor(f, "editor");
    const auth = bearer(await accessToken(f, keyFile));
    await f.compat.revokeCredential("p1", keyFile.private_key_id as CredentialId, Date.now());
    expect((await setAllUsers(f, auth)).status).toBe(401);
    expect(await accessOf(f, id)).toBe("restricted");
  });
});

describe("keys the ACL routes do not resolve", () => {
  test("a missing key answers 404 on every route", async () => {
    const { f, editor } = await seeded("restricted");
    const missing = `/storage/v1/b/media/o/${encodeURIComponent("assets/zz/none.png")}/acl`;
    expect((await call(f, editor, "GET", missing)).status).toBe(404);
    expect((await call(f, editor, "GET", `${missing}/allUsers`)).status).toBe(404);
    expect((await call(f, editor, "PUT", `${missing}/allUsers`, { entity: "allUsers", role: "READER" })).status).toBe(404);
    expect((await call(f, editor, "DELETE", `${missing}/allUsers`)).status).toBe(404);
  });

  test("a folder binding in a bucket that mounts no folders answers 404 and leaves its asset's mode alone", async () => {
    const { f, id, editor } = await seeded("restricted");
    const folder = "assets/cd/ef/" as ObjectKey;
    const claim = await f.compat.claim("media" as BucketName, folder, "folder", Date.now(), 0);
    if (claim.kind !== "claimed") throw new Error("claim failed");
    await f.compat.bind("media" as BucketName, folder, claim.token, id);
    for (const key of ["assets/cd/ef/", "assets/cd/ef/a.png", "assets/cd/ef/a/entry.txt"]) {
      const path = `/storage/v1/b/media/o/${encodeURIComponent(key)}/acl/allUsers`;
      expect((await call(f, editor, "PUT", path, { entity: "allUsers", role: "READER" })).status).toBe(404);
      expect((await call(f, editor, "DELETE", path)).status).toBe(404);
    }
    expect(await accessOf(f, id)).toBe("restricted");
  });
});

describe("an access change that lands while an ACL call is in flight", () => {
  test("a REST password set between the ACL read and its write is kept: the grant answers 503 and writes nothing", async () => {
    const { f, id, editor } = await seeded("restricted");
    const find = f.versions.findServed.bind(f.versions);
    let reads = 0;
    f.versions.findServed = async (assetId) => {
      const read = await find(assetId);
      // The route reads the asset twice. The change lands after the last read.
      if (assetId === id && ++reads === 2) {
        await protect(f.metadata, id, "pw");
      }
      return read;
    };
    const res = await setAllUsers(f, editor);
    expect(reads).toBe(2);
    expect(res.status).toBe(503);
    expect(await accessOf(f, id)).toBe("password");
    expect(await f.metadata.findProtection(id)).not.toBeNull();
  });

  test("a REST restrict between the read and the revoke's write answers 503 and the asset stays restricted", async () => {
    const { f, id, editor } = await seeded("public");
    const find = f.versions.findServed.bind(f.versions);
    let reads = 0;
    f.versions.findServed = async (assetId) => {
      const read = await find(assetId);
      // The route reads the asset twice. The change lands after the last read.
      if (assetId === id && ++reads === 2) {
        await f.metadata.setProtection(id, { access: "restricted" });
      }
      return read;
    };
    expect((await deleteAllUsers(f, editor)).status).toBe(503);
    expect(reads).toBe(2);
    expect(await accessOf(f, id)).toBe("restricted");
  });
});

describe("a V4 signed URL on an object ACL", () => {
  test.each([
    ["GET", ACL, "restricted"],
    ["GET", `${ACL}/allUsers`, "public"],
    ["POST", ACL, "restricted"],
    ["PUT", `${ACL}/allUsers`, "restricted"],
    ["PATCH", `${ACL}/allUsers`, "public"],
    ["DELETE", `${ACL}/allUsers`, "public"],
  ] as const)("%s %s answers 501 and keeps the asset %s", async (method, path, access) => {
    const { f, id } = await seeded(access);
    const url = await signedUrl(await keyFor(f, "editor"), { method, path });
    const body = method === "GET" || method === "DELETE" ? undefined : JSON.stringify({ entity: "allUsers", role: "READER" });
    const res = await f.app.request(url, { method, headers: { Host: new URL(API).host }, body });
    expect(res.status).toBe(501);
    expect(await accessOf(f, id)).toBe(access);
  });
});
