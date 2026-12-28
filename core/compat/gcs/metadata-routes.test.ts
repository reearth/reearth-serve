import { describe, expect, test } from "vitest";
import { accessToken, bearer, compatFixture, keyFor, onApi, signedUrl } from "../../../adapters/memory/gcs-fixture";
import { MOUNT, zipOf } from "../../../adapters/memory/mount-fixture";
import type { ServiceRole } from "../../auth/types";
import type { BucketName } from "../model";

const media = "media" as BucketName;
const KEY = "assets/aa/bb/photo.jpg";

async function withObject() {
  const f = await compatFixture();
  await f.compat.deleteBucket("p1", media, 0);
  await f.compat.insertBucket({ name: media, projectId: "p1", mount: MOUNT, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  const as = async (role: ServiceRole, bucket = "media") => bearer(await accessToken(f, await keyFor(f, role, bucket)));
  const editor = await as("editor");
  const put = (key: string, body: string | Uint8Array) => onApi(f, `/media/${key}`, {
    method: "PUT", body: body as BodyInit,
    headers: { ...editor, "Content-Length": String(body.length), "Content-Type": "image/jpeg", "x-goog-meta-a": "1", "x-goog-meta-b": "2" },
  });
  expect((await put(KEY, "bytes")).status).toBe(200);
  const send = async (method: string, body: unknown, { query = "", key = KEY, auth = editor }: { query?: string; key?: string; auth?: Record<string, string> } = {}) => {
    const res = await onApi(f, `/storage/v1/b/media/o/${encodeURIComponent(key)}${query}`, {
      method, headers: { ...auth, "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> };
  };
  const get = async () => await (await onApi(f, `/storage/v1/b/media/o/${encodeURIComponent(KEY)}`, { headers: editor })).json() as Record<string, unknown>;
  return { ...f, as, put, send, get };
}

describe("an object's metadata", () => {
  test("PATCH merges and deletes with null, PUT replaces, and neither changes anything else", async () => {
    const f = await withObject();
    const before = await f.get();
    const access = [...f.metadata.assets.values()].find((a) => a.filename === "photo.jpg")!.access;
    const patched = await f.send("PATCH", { metadata: { b: null, c: "3" } });
    expect(patched).toMatchObject({ status: 200, body: { metadata: { a: "1", c: "3" } } });
    expect(await f.get()).toEqual({ ...before, metadata: { a: "1", c: "3" } });
    expect((await f.send("PUT", { contentType: "image/jpeg", metadata: { d: "4" } })).status).toBe(200);
    expect(await f.get()).toEqual({ ...before, metadata: { d: "4" } });
    expect([...f.metadata.assets.values()].find((a) => a.filename === "photo.jpg")!.access).toBe(access);
    expect((await f.send("PATCH", { metadata: null })).status).toBe(200);
    expect((await f.get()).metadata ?? {}).toEqual({});
  });

  test("a version's metadata is its own", async () => {
    const f = await withObject();
    await f.send("PATCH", { metadata: { a: "old" } });
    await f.put(KEY, "newer bytes");
    expect((await f.get()).metadata).toEqual({ a: "1", b: "2" });
    await f.send("PATCH", { metadata: { a: "new" } });
    expect((await f.get()).metadata).toEqual({ a: "new", b: "2" });
  });

  test("an edit answers 503 when the first version is deleted before it is written", async () => {
    const f = await withObject();
    const [id, asset] = [...f.metadata.assets].find(([, a]) => a.filename === "photo.jpg")!;
    const { writes } = f.deps;
    const edit = writes.editUserMeta.bind(writes);
    writes.editUserMeta = async (input) => {
      f.metadata.assets.set(id, { ...asset, originalDeleted: true });
      return edit(input);
    };
    expect((await f.send("PATCH", { metadata: { a: "9" } })).status).toBe(503);
    expect(f.metadata.assets.get(id)!.userMeta).toEqual(asset.userMeta);
  });

  test("edits at once all land", async () => {
    const f = await withObject();
    await Promise.all(["x", "y", "z"].map((name) => f.send("PATCH", { metadata: { [name]: name } })));
    expect((await f.get()).metadata).toEqual({ a: "1", b: "2", x: "x", y: "y", z: "z" });
  });

  test("a precondition is kept", async () => {
    const f = await withObject();
    const { generation } = await f.get();
    const edit = { metadata: { a: "9" } };
    expect((await f.send("PUT", edit, { query: `?ifGenerationNotMatch=${String(generation)}` })).status).toBe(412);
    expect((await f.send("PATCH", edit, { query: "?ifMetagenerationNotMatch=" })).status).toBe(501);
    expect((await f.send("PATCH", edit, { query: "?ifGenerationMatch=5" })).status).toBe(412);
    expect((await f.send("PATCH", edit, { query: "?ifGenerationMatch=0" })).status).toBe(412);
    expect((await f.send("PATCH", edit, { query: "?generation=5" })).status).toBe(404);
    expect((await f.send("PATCH", edit, { query: "?ifMetagenerationMatch=1" })).status).toBe(501);
    expect((await f.send("PATCH", edit, { query: "?ifGenerationMatch=x" })).status).toBe(400);
    expect((await f.get()).metadata).toEqual({ a: "1", b: "2" });
    expect((await f.send("PATCH", edit, { query: `?ifGenerationMatch=${String(generation)}` })).status).toBe(200);
  });

  test.each<[string, unknown, number]>([
    ["another content type", { contentType: "text/html" }, 501],
    ["its own content type", { contentType: "image/jpeg" }, 200],
    ["a cache rule", { cacheControl: "no-store" }, 501],
    ["an ACL", { acl: [{ entity: "allUsers", role: "READER" }] }, 501],
    ["a value that is no string", { metadata: { a: 1 } }, 400],
    ["a header break", { metadata: { a: "1\r\nSet-Cookie: x" } }, 400],
    ["more than 8 KiB", { metadata: { a: "x".repeat(9000) } }, 400],
    ["no JSON", "{", 400],
    ["a list", [], 400],
  ])("%s: %j answers %i", async (_, body, status) => {
    const f = await withObject();
    expect((await f.send("PATCH", body)).status).toBe(status);
    if (status !== 200) expect((await f.get()).metadata).toEqual({ a: "1", b: "2" });
  });

  test("an entry has its archive's, and a missing key has none", async () => {
    const f = await withObject();
    await f.put("assets/aa/cc/city.zip", zipOf("a.json"));
    expect((await f.send("PATCH", { metadata: {} }, { key: "assets/aa/cc/city/a.json" })).status).toBe(409);
    expect((await f.send("PATCH", { metadata: {} }, { key: "none" })).status).toBe(404);
  });

  test("needs the right to change an asset, in this bucket, from the caller and not from a signed URL", async () => {
    const f = await withObject();
    const edit = { metadata: { a: "9" } };
    expect((await f.send("PATCH", edit, { auth: {} })).status).toBe(401);
    expect((await f.send("PATCH", edit, { auth: await f.as("viewer") })).status).toBe(403);
    expect((await f.send("PATCH", edit, { auth: await f.as("editor", "other") })).status).toBe(404);
    const path = `/storage/v1/b/media/o/${encodeURIComponent(KEY)}`;
    const url = await signedUrl(await keyFor(f, "editor"), { method: "PATCH", path });
    expect((await f.app.request(url, { method: "PATCH", headers: { Host: "storage.example.test" }, body: JSON.stringify(edit) })).status).toBeGreaterThanOrEqual(400);
    expect((await f.get()).metadata).toEqual({ a: "1", b: "2" });
  });
});
