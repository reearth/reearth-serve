import { beforeEach, describe, expect, test } from "vitest";
import { accessToken, bearer, compatFixture, keyFor, onApi, signedUrl, type Fixture } from "../../../adapters/memory/gcs-fixture";

let f: Fixture;
let editor: Record<string, string>;
beforeEach(async () => {
  f = await compatFixture();
  editor = bearer(await accessToken(f, await keyFor(f, "editor")));
});

const write = async (name: string, text: string, query = "") => {
  const res = await onApi(f, `/upload/storage/v1/b/media/o?uploadType=media&name=${encodeURIComponent(name)}${query}`, {
    method: "POST", headers: { ...editor, "Content-Type": "text/plain", "Content-Length": String(text.length) }, body: text,
  });
  expect(res.status).toBe(200);
  return await res.json() as { generation: string; md5Hash: string };
};
const post = (path: string, body?: unknown, headers = editor) =>
  onApi(f, `/storage/v1/b/${path}`, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
const read = async (name: string) => {
  const res = await onApi(f, `/storage/v1/b/media/o/${encodeURIComponent(name)}?alt=media`, { headers: editor });
  return res.status === 200 ? res.text() : res.status;
};
const FROM = `media/o/${encodeURIComponent("dir/a.txt")}`;
const TO = `media/o/${encodeURIComponent("dir/b.txt")}`;

describe("objects.rewrite and objects.copy", () => {
  test("copy in one call, with the source's metadata when the body is empty", async () => {
    const source = await write("dir/a.txt", "hello");
    const rewritten = await post(`${FROM}/rewriteTo/b/${TO}?alt=json&prettyPrint=false&projection=full&rewriteToken=`, {});
    expect(rewritten.status).toBe(200);
    expect(await rewritten.json()).toMatchObject({
      kind: "storage#rewriteResponse", done: true, objectSize: "5", totalBytesRewritten: "5",
      resource: { name: "dir/b.txt", contentType: "text/plain", md5Hash: source.md5Hash },
    });
    expect(await read("dir/b.txt")).toBe("hello");
    const copied = await post(`${FROM}/copyTo/b/media/o/c`, { contentType: "a/b", metadata: { k: "v" } });
    expect(await copied.json()).toMatchObject({ kind: "storage#object", name: "c", contentType: "a/b", metadata: { k: "v" } });
  });

  test("generations and ACLs of both ends are held to", async () => {
    const { generation } = await write("dir/a.txt", "hello");
    const status = async (query: string) => (await post(`${FROM}/copyTo/b/${TO}?${query}`)).status;
    expect(await status("sourceGeneration=1")).toBe(404);
    expect(await status("ifSourceGenerationMatch=1")).toBe(412);
    expect(await status("ifGenerationMatch=1")).toBe(412);
    expect(await status("ifGenerationMatch=x")).toBe(400);
    expect(await status("destinationPredefinedAcl=authenticatedRead")).toBe(400);
    expect(await read("dir/b.txt")).toBe(404);
    expect(await status(`ifGenerationMatch=0&sourceGeneration=${generation}&ifSourceGenerationMatch=${generation}&destinationPredefinedAcl=publicRead`)).toBe(200);
    expect(await status("ifGenerationMatch=0")).toBe(412);
    const acl = await (await onApi(f, `/storage/v1/b/${TO}/acl`, { headers: editor })).json() as { items: unknown[] };
    expect(acl.items).toHaveLength(1);
  });

  test("the metadata is not read for a caller who may not write to the destination", async () => {
    await write("dir/a.txt", "hello");
    const viewer = bearer(await accessToken(f, await keyFor(f, "viewer")));
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true;
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const res = await onApi(f, `/storage/v1/b/${FROM}/copyTo/b/${TO}`, { method: "POST", headers: viewer, body, duplex: "half" } as RequestInit);
    expect([res.status, pulled]).toEqual([403, false]);
    expect(await read("dir/b.txt")).toBe(404);
  });

  test("what a copy cannot do is not implemented, and nothing is copied", async () => {
    await write("dir/a.txt", "hello");
    for (const query of ["rewriteToken=abc", "ifMetagenerationMatch=1", "ifSourceGenerationNotMatch=1", "destinationKmsKeyName=k"]) {
      expect((await post(`${FROM}/rewriteTo/b/${TO}?${query}`)).status).toBe(501);
    }
    for (const body of [{ cacheControl: "no-store" }, { storageClass: "COLDLINE" }, { acl: [{ entity: "allUsers", role: "READER" }] }]) {
      expect((await post(`${FROM}/copyTo/b/${TO}`, body)).status).toBe(501);
    }
    expect((await post(`${FROM}/copyTo/b/${TO}`, { metadata: { k: 1 } })).status).toBe(400);
    expect((await post(`${FROM}/copyTo/b/${TO}`, [])).status).toBe(400);
    expect(await read("dir/b.txt")).toBe(404);
  });

  test("another bucket does not exist, a viewer may not copy, and a signed URL is not for this", async () => {
    await write("dir/a.txt", "hello");
    for (const bucket of ["other", "nowhere"]) {
      expect((await post(`${FROM}/copyTo/b/${bucket}/o/x`)).status).toBe(404);
      expect((await post(`${bucket}/o/x/copyTo/b/${TO}`)).status).toBe(404);
    }
    const key = await keyFor(f, "viewer");
    expect((await post(`${FROM}/copyTo/b/${TO}`, undefined, bearer(await accessToken(f, key)))).status).toBe(403);
    const url = await signedUrl(await keyFor(f, "editor"), { method: "POST", path: `/storage/v1/b/${FROM}/copyTo/b/${TO}` });
    expect((await onApi(f, url.slice(url.indexOf("/storage/")), { method: "POST" })).status).toBeGreaterThanOrEqual(400);
    expect(await read("dir/b.txt")).toBe(404);
  });
});
