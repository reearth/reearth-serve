import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { accessToken, bearer, keyFor, onApi } from "../../adapters/memory/gcs-fixture";
import { MOUNT, zipOf } from "../../adapters/memory/mount-fixture";
import { codeOf, s3Fixture } from "../../adapters/memory/s3-fixture";
import { headersOf, upstreamServer, type UpstreamServer } from "../../adapters/memory/upstream-fixture";
import { RequestTimes, within } from "../request-log/times";
import { hexOf } from "./hash";
import type { BucketName, ObjectAccess, ObjectKey } from "./model";

const media = "media" as BucketName;
let server: UpstreamServer;
beforeAll(async () => { server = await upstreamServer(); });
afterEach(() => {
  server.be(null);
  server.objects.clear();
  server.requests.length = 0;
  vi.restoreAllMocks();
});
afterAll(() => server.close());

async function fallenBack({ access = "public", mounted = true }: { access?: ObjectAccess; mounted?: boolean } = {}) {
  const f = await s3Fixture({}, { compatUpstreams: server.upstreams({ timeouts: { answerMs: 500, idleMs: 500 } }) });
  await f.compat.deleteBucket("p1", media, 0);
  await f.compat.insertBucket({ name: media, projectId: "p1", mount: mounted ? MOUNT : null, createdAt: 0, defaultObjectAccess: access, upstream: "old" });
  const auth = bearer(await accessToken(f, await keyFor(f, "editor")));
  const s3Key = await f.keyFor();
  const at = (key: string) => key.split("/").map(encodeURIComponent).join("/");
  const json = (method: string, key: string, init: RequestInit & { query?: string } = {}) =>
    onApi(f, `/storage/v1/b/media/o/${encodeURIComponent(key)}${init.query ?? ""}`, { ...init, method, headers: { ...auth, ...init.headers } });
  return {
    ...f, auth, json, s3Key,
    get: (key: string, headers: Record<string, string> = {}, method = "GET") => onApi(f, `/media/${at(key)}`, { method, headers: { ...auth, ...headers } }),
    put: (key: string, body: string | Uint8Array, headers: Record<string, string> = {}) =>
      onApi(f, `/media/${at(key)}`, { method: "PUT", headers: { ...auth, "Content-Length": String(body.length), ...headers }, body: body as BodyInit }),
    s3: (method: string, key: string, headers: Record<string, string> = {}, body?: string) => f.send(method, `/media/${at(key)}`, { headers, body }, s3Key),
    anyone: (key: string, init: RequestInit = {}) =>
      f.app.request(`https://media.objects.example.test/${at(key)}`, { ...init, headers: { Host: "media.objects.example.test", ...init.headers } }),
    queued: () => [...f.compat.imports.rows.values()].map((r) => r.key),
  };
}

const PHOTO = "assets/aa/bb/photo.jpg";
const photo = (body = "0123456789") => server.put(PHOTO, body, { headers: { "Content-Type": "image/jpeg", "x-amz-meta-app": "7", "Set-Cookie": "sid=1", "X-Secret": "s" } });

describe("a key that names nothing in Serve is read from the upstream", () => {
  test("the same object through every reader, with none of the upstream's other headers", async () => {
    photo();
    const f = await fallenBack();
    const meta = await (await f.json("GET", PHOTO)).json() as Record<string, unknown>;
    expect(meta).toMatchObject({ name: PHOTO, size: "10", contentType: "image/jpeg", metadata: { app: "7" }, updated: "2025-01-02T03:04:05.000Z" });

    const xml = await f.get(PHOTO);
    expect(await xml.text()).toBe("0123456789");
    expect(xml.headers.get("x-goog-generation")).toBe(meta.generation);
    const s3 = await f.s3("GET", PHOTO);
    expect(await s3.text()).toBe("0123456789");
    const head = await f.s3("HEAD", PHOTO);
    expect([head.status, head.headers.get("Content-Length"), head.headers.get("ETag")]).toEqual([200, "10", s3.headers.get("ETag")]);
    const anyone = await f.anyone(PHOTO);
    expect(await anyone.text()).toBe("0123456789");
    for (const res of [xml, s3, head, anyone]) {
      expect(res.headers.has("Set-Cookie") || res.headers.has("X-Secret")).toBe(false);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
    const again = await (await f.json("GET", PHOTO)).json() as Record<string, unknown>;
    expect([again.generation, again.etag]).toEqual([meta.generation, meta.etag]);
  });

  test("the line of a request says that the object came from the upstream", async () => {
    photo();
    const f = await fallenBack();
    const copy = (key: string) => f.s3("PUT", "copy.jpg", { "x-amz-copy-source": `/media/${key}` });
    for (const read of [f.get, f.anyone, (key: string) => f.s3("GET", key), copy]) {
      const times = new RequestTimes();
      expect((await within(times, async () => read(PHOTO))).status).toBe(200);
      expect(times.soFar().about.file).toBe("upstream");
    }
  });

  test("ranges reach the upstream as ranges", async () => {
    photo();
    const f = await fallenBack();
    for (const res of [await f.get(PHOTO, { Range: "bytes=2-4" }), await f.s3("GET", PHOTO, { Range: "bytes=2-4" }), await f.anyone(PHOTO, { headers: { Range: "bytes=2-4" } })]) {
      expect([res.status, await res.text(), res.headers.get("Content-Range")]).toEqual([206, "234", "bytes 2-4/10"]);
    }
    expect(server.requests.filter((r) => r.method === "GET").every((r) => r.headers.range === "bytes=2-4")).toBe(true);
    expect((await f.get(PHOTO, { Range: "bytes=10-" })).status).toBe(416);
    expect(await codeOf(await f.s3("GET", PHOTO, { Range: "bytes=10-" }))).toBe("416 InvalidRange");
  });

  test("conditions compare with the upstream's object", async () => {
    photo();
    const f = await fallenBack();
    const etag = (await f.s3("HEAD", PHOTO)).headers.get("ETag")!;
    expect((await f.s3("GET", PHOTO, { "If-None-Match": etag })).status).toBe(304);
    expect(await codeOf(await f.s3("GET", PHOTO, { "If-Match": '"x"' }))).toBe("412 PreconditionFailed");
    const anyone = (await f.anyone(PHOTO)).headers.get("ETag")!;
    expect((await f.anyone(PHOTO, { headers: { "If-None-Match": anyone } })).status).toBe(304);
  });

  test("a create-only write is refused, and one that names the upstream's version replaces it", async () => {
    photo();
    const f = await fallenBack();
    const { generation } = await (await f.json("GET", PHOTO)).json() as { generation: string };
    expect((await f.put(PHOTO, "new", { "x-goog-if-generation-match": "0" })).status).toBe(412);
    expect(await codeOf(await f.s3("PUT", PHOTO, { "If-None-Match": "*" }, "new"))).toBe("412 PreconditionFailed");
    expect((await f.put(PHOTO, "new", { "x-goog-if-generation-match": "5" })).status).toBe(412);
    expect((await f.put(PHOTO, "new", { "x-goog-if-generation-match": generation })).status).toBe(200);
    expect(await (await f.get(PHOTO)).text()).toBe("new");
    expect((await f.put("none.txt", "new", { "x-goog-if-generation-match": "0" })).status).toBe(200);
  });

  test("it can be copied", async () => {
    photo();
    const f = await fallenBack();
    expect((await f.s3("PUT", "copy.jpg", { "x-amz-copy-source": `/media/${PHOTO}` })).status).toBe(200);
    server.objects.clear();
    expect(await (await f.get("copy.jpg")).text()).toBe("0123456789");
    expect(await (await f.json("GET", "copy.jpg")).json()).toMatchObject({ contentType: "image/jpeg", metadata: { app: "7" } });
  });

  test("an object stored as gzip is decoded for who cannot take it and passed on to who can", async () => {
    const stored = gzipSync("plain text");
    server.put("t.txt", stored, { headers: { "Content-Encoding": "gzip" } });
    const f = await fallenBack();
    for (const read of [f.get, (key: string, headers = {}) => f.anyone(key, { headers })]) {
      const plain = await read("t.txt");
      expect([plain.headers.get("Content-Encoding"), await plain.text()]).toEqual([null, "plain text"]);
      const raw = await read("t.txt", { "Accept-Encoding": "gzip" });
      expect(raw.headers.get("Content-Encoding")).toBe("gzip");
      expect(Buffer.from(await raw.arrayBuffer())).toEqual(stored);
    }
    const s3 = await f.s3("GET", "t.txt");
    expect(Buffer.from(await s3.arrayBuffer())).toEqual(stored);
  });

  test("a range is kept under If-Range only for the tag the object went out with", async () => {
    photo();
    const f = await fallenBack();
    for (const read of [f.get, (key: string, headers = {}) => f.anyone(key, { headers })]) {
      const etag = (await read(PHOTO)).headers.get("ETag")!;
      const part = await read(PHOTO, { Range: "bytes=2-3", "If-Range": etag });
      expect([part.status, await part.text()]).toEqual([206, "23"]);
      const whole = await read(PHOTO, { Range: "bytes=2-3", "If-Range": '"another"' });
      expect([whole.status, await whole.text()]).toEqual([200, "0123456789"]);
    }
  });

  test("listings show only what Serve has", async () => {
    photo();
    const f = await fallenBack();
    const listed = await onApi(f, "/storage/v1/b/media/o", { headers: f.auth });
    expect(await listed.json()).toMatchObject({ items: [] });
  });

  test("an access or metadata change waits for the import", async () => {
    photo();
    const f = await fallenBack();
    const change = await f.json("PATCH", PHOTO, { body: "{}", headers: { "Content-Type": "application/json" } });
    expect([change.status, change.headers.get("Retry-After")]).toEqual([503, "1"]);
    expect((await onApi(f, `/storage/v1/b/media/o/${encodeURIComponent(PHOTO)}/acl/allUsers`, { method: "DELETE", headers: f.auth })).status).toBe(503);
    expect(f.queued()).toEqual([PHOTO]);
  });

  test("a change is refused for good once the import has failed, and for a file its archive would bring", async () => {
    photo();
    server.put("assets/aa/bb/city/a.json", "{}");
    const f = await fallenBack();
    const change = (key: string) => f.json("PATCH", key, { body: "{}", headers: { "Content-Type": "application/json" } });
    expect((await change(PHOTO)).status).toBe(503);
    const { attempt } = (await f.compat.imports.claim(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, "x"))!;
    await f.compat.imports.settle(attempt, { state: "failed", error: "too_large" }, 0);
    const refused = await change(PHOTO);
    expect([refused.status, refused.headers.get("Retry-After")]).toEqual([409, null]);
    expect((await change("assets/aa/bb/city/a.json")).status).toBe(409);
  });
});

describe("who may read it", () => {
  test("a credential of another bucket cannot, and nobody asks the upstream for it", async () => {
    photo();
    const f = await fallenBack();
    const stranger = bearer(await accessToken(f, await keyFor(f, "editor", "other")));
    expect((await onApi(f, `/media/${PHOTO}`, { headers: stranger })).status).toBe(404);
    expect((await onApi(f, `/media/${PHOTO}`)).status).toBe(401);
    expect(server.requests).toEqual([]);
  });

  test("on the objects host nobody can when the bucket's default is restricted", async () => {
    photo();
    const f = await fallenBack({ access: "restricted" });
    expect((await f.anyone(PHOTO)).status).toBe(404);
    expect(server.requests).toEqual([]);
    expect((await f.get(PHOTO)).status).toBe(200);
  });

  test("a restricted object in Serve hides the upstream's, and the upstream is asked as for any miss", async () => {
    photo("from upstream");
    const f = await fallenBack();
    expect((await f.put(PHOTO, "private", { "x-goog-acl": "private" })).status).toBe(200);
    const answers = [await f.anyone(PHOTO), await f.anyone("assets/aa/bb/none.jpg")];
    expect(answers.map((r) => r.status)).toEqual([404, 404]);
    expect(await answers[0].text()).toBe(await answers[1].text());
    expect(server.requests.map((r) => r.method)).toEqual(["HEAD", "HEAD"]);
    server.be((_, res) => void res.writeHead(500).end());
    expect([(await f.anyone(PHOTO)).status, (await f.anyone("assets/aa/bb/none.jpg")).status]).toEqual([503, 503]);
  });

  test("a page from the upstream cannot run on the objects host", async () => {
    server.put("page.html", "<script>1</script>", { headers: { "Content-Type": "text/html" } });
    server.put("local.html", "", {});
    const f = await fallenBack();
    await f.put("own.html", "<script>1</script>", { "Content-Type": "text/html" });
    const [theirs, own] = [await f.anyone("page.html"), await f.anyone("own.html")];
    for (const name of ["Content-Disposition", "Content-Security-Policy", "X-Content-Type-Options", "Cache-Control", "Access-Control-Allow-Origin", "Vary"]) {
      expect([name, theirs.headers.get(name)?.replace("page.html", "own.html")]).toEqual([name, own.headers.get(name) ?? undefined]);
    }
    expect(theirs.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(theirs.headers.get("Content-Security-Policy") ?? theirs.headers.get("Content-Disposition")).toMatch(/sandbox|attachment/);
  });
});

describe("a delete holds", () => {
  test.each(["gcs", "s3"])("over %s, of a key only the upstream has, and again after a later write", async (api) => {
    photo();
    const f = await fallenBack();
    const remove = async () => expect((await (api === "gcs" ? f.json("DELETE", PHOTO) : f.s3("DELETE", PHOTO))).status).toBe(204);
    const seen = async () => [(await f.get(PHOTO)).status, (await f.s3("HEAD", PHOTO)).status, (await f.anyone(PHOTO)).status];
    expect(await seen()).toEqual([200, 200, 200]);
    await remove();
    expect(await seen()).toEqual([404, 404, 404]);
    expect((await f.put(PHOTO, "again")).status).toBe(200);
    expect(await (await f.get(PHOTO)).text()).toBe("again");
    await remove();
    expect(await seen()).toEqual([404, 404, 404]);
  });

  test("a conditional upstream delete queues nothing and hides only a matching object", async () => {
    photo();
    const f = await fallenBack();
    const del = (g: string) => f.json("DELETE", PHOTO, { query: `?ifGenerationMatch=${g}` });
    expect((await del("5")).status).toBe(412);
    expect(f.queued()).toEqual([]);
    expect(f.compat.tombstones.rows.size).toBe(0);
    const read = await f.get(PHOTO);
    expect(await read.text()).toBe("0123456789");
    expect((await del(read.headers.get("x-goog-generation")!)).status).toBe(204);
    expect((await f.get(PHOTO)).status).toBe(404);
  });

  test("a binding without an asset has no generation to delete", async () => {
    const f = await fallenBack({ mounted: false });
    await f.put(PHOTO, "old");
    const binding = await f.compat.findBinding(media, PHOTO as ObjectKey);
    f.metadata.assets.delete(binding!.assetId);
    expect((await f.json("DELETE", PHOTO, { query: "?ifGenerationNotMatch=0" })).status).toBe(404);
    expect(await f.compat.findBinding(media, PHOTO as ObjectKey)).toEqual(binding);
    expect(f.compat.tombstones.rows.size).toBe(0);
  });

  test("a mounted file bound during the upstream check stays visible", async () => {
    photo();
    const f = await fallenBack();
    const store = f.compat.tombstones;
    const save = store.addIfUnbound.bind(store);
    vi.spyOn(store, "addIfUnbound").mockImplementationOnce(async (...args) => {
      await f.put(PHOTO, "new");
      return save(...args);
    });
    expect((await f.json("DELETE", PHOTO, { query: "?ifGenerationNotMatch=0" })).status).toBe(503);
    expect(store.rows.size).toBe(0);
    const read = await f.get(PHOTO);
    expect(await read.text()).toBe("new");
    const query = `?generation=${read.headers.get("x-goog-generation")}`;
    expect((await f.json("DELETE", PHOTO, { query })).status).toBe(204);
    expect((await f.get(PHOTO)).status).toBe(404);
  });

  test("of an archive hides the files the upstream extracted from it, and no neighbour", async () => {
    server.put("assets/aa/bb/city.zip", "zip");
    server.put("assets/aa/bb/city/a.json", "{}");
    server.put("assets/aa/bb/readme.txt", "r");
    const f = await fallenBack();
    expect((await f.get("assets/aa/bb/city/a.json")).status).toBe(200);
    await f.json("DELETE", "assets/aa/bb/city.zip");
    expect((await f.get("assets/aa/bb/city/a.json")).status).toBe(404);
    expect((await f.get("assets/aa/bb/readme.txt")).status).toBe(200);
  });

  test("an asset deleted some other way than its key stays hidden too", async () => {
    photo();
    const f = await fallenBack();
    await f.put(PHOTO, "local");
    const [asset] = [...f.metadata.assets.values()].filter((a) => a.filename === "photo.jpg");
    await f.deps.writes.deleteAsset({ asset });
    expect((await f.get(PHOTO)).status).toBe(404);
  });

  test("a delete cut off after its first step has hidden the key", async () => {
    photo();
    const f = await fallenBack();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const add = f.compat.tombstones.add.bind(f.compat.tombstones);
    vi.spyOn(f.compat.tombstones, "add").mockImplementationOnce(async (...args) => {
      await add(...args);
      throw new Error("the process died");
    });
    expect((await f.json("DELETE", PHOTO)).status).toBe(500);
    expect((await f.get(PHOTO)).status).toBe(404);
  });

  test("a delete refused because the key is held has hidden nothing", async () => {
    server.put("assets/aa/bb/city/a.json", "{}");
    const f = await fallenBack();
    await f.put("assets/aa/bb/city.7z", "7z");
    vi.spyOn(f.compat, "lease").mockResolvedValueOnce(false);
    expect((await f.json("DELETE", "assets/aa/bb/city.7z")).status).toBe(503);
    expect(f.compat.tombstones.rows.size).toBe(0);
    expect((await f.json("DELETE", "assets/aa/bb/city.7z")).status).toBe(204);
    expect((await f.get("assets/aa/bb/city/a.json")).status).toBe(404);
  });

  test("a delete that finds nothing still removes what an import binds meanwhile", async () => {
    photo();
    const f = await fallenBack();
    const add = f.compat.tombstones.add.bind(f.compat.tombstones);
    vi.spyOn(f.compat.tombstones, "add").mockImplementationOnce(async (...args) => {
      await f.put(PHOTO, "bound just before");
      await add(...args);
    });
    expect((await f.json("DELETE", PHOTO)).status).toBe(204);
    expect((await f.get(PHOTO)).status).toBe(404);
  });
});

describe("an archive that Serve holds", () => {
  const names = async (f: Awaited<ReturnType<typeof fallenBack>>, query = "") => {
    const json = await (await onApi(f, `/storage/v1/b/media/o${query}`, { headers: f.auth })).json() as { items?: { name: string }[]; prefixes?: string[] };
    const s3 = await (await f.send("GET", `/media?list-type=2${query.replace("?", "&")}`, {}, f.s3Key)).text();
    const listed = [...(json.items ?? []).map((o) => o.name), ...(json.prefixes ?? [])];
    expect([...s3.matchAll(/<(?:Key|CommonPrefixes><Prefix)>([^<]*)</g)].map((m) => m[1])).toEqual(listed);
    return listed;
  };
  const ZIP = "assets/aa/bb/city.zip";
  const ENTRY = "assets/aa/bb/city/a.json";

  test.each(["entry", "large table", "large table after lease"])("a conditional delete refuses an archive %s", async (kind) => {
    const f = await fallenBack();
    if (kind === "large table after lease") await f.put(ENTRY, "own");
    await f.put(ZIP, zipOf("a.json"));
    if (kind !== "entry") vi.spyOn(f.deps.archives, "load").mockResolvedValueOnce({ ok: false, reason: "too-large" });
    const lease = f.compat.lease.bind(f.compat);
    vi.spyOn(f.compat, "lease").mockImplementationOnce(async (...args) => {
      const held = await lease(...args);
      const key = ENTRY as ObjectKey;
      await f.compat.deleteBinding(media, key, (await f.compat.findBinding(media, key))!.assetId);
      return held;
    });
    expect((await f.json("DELETE", ENTRY, { query: "?ifGenerationNotMatch=0" })).status).toBe(501);
    expect(f.compat.tombstones.rows.size).toBe(0);
  });

  test.each(["new file", "changed binding", "missing generation"])("a conditional delete stops on a %s", async (kind) => {
    const f = await fallenBack();
    await f.put(PHOTO, "file");
    const key = PHOTO as ObjectKey;
    if (kind === "new file") vi.spyOn(f.compat, "findBindings").mockResolvedValueOnce([]);
    if (kind === "missing generation") vi.spyOn(f.compat, "records").mockResolvedValueOnce(new Map());
    if (kind === "changed binding") {
      const lease = f.compat.lease.bind(f.compat);
      vi.spyOn(f.compat, "lease").mockImplementationOnce(async (...args) => {
        const held = await lease(...args);
        await f.deps.writes.deleteAsset({ asset: [...f.metadata.assets.values()].find((a) => a.filename === "photo.jpg")! });
        await f.put(ZIP, zipOf("a.json"));
        await f.put(key, "replacement");
        return held;
      });
    }
    expect((await f.json("DELETE", key, { query: "?ifGenerationNotMatch=0" })).status).toBe(kind === "missing generation" ? 404 : 503);
    expect((await f.get(key)).status).toBe(200);
  });

  test("shows no entry whose key was deleted, before or after it was written, in any read or listing", async () => {
    server.put(ENTRY, "the upstream's");
    const f = await fallenBack();
    expect((await f.json("DELETE", ENTRY)).status).toBe(204);
    await f.put(ZIP, zipOf("a.json", "b/c.json", "d.json"));
    expect((await f.s3("DELETE", "assets/aa/bb/city/b/c.json")).status).toBe(204);
    for (const key of [ENTRY, "assets/aa/bb/city/b/c.json"]) {
      expect((await f.get(key)).status).toBe(404);
      expect((await f.json("GET", key)).status).toBe(404);
      expect(await codeOf(await f.s3("GET", key))).toBe("404 NoSuchKey");
      expect((await f.anyone(key)).status).toBe(404);
      expect((await f.json("POST", key, { query: "/copyTo/b/media/o/copy" })).status).toBe(404);
    }
    expect((await f.anyone("assets/aa/bb/city/d.json")).status).toBe(200);
    expect(await names(f)).toEqual([ZIP, "assets/aa/bb/city/d.json"]);
    expect(await names(f, "?prefix=assets/aa/bb/city/&delimiter=/")).toEqual(["assets/aa/bb/city/d.json"]);
    await f.put(ZIP, zipOf("a.json", "e.json"));
    expect(await names(f)).toEqual([ZIP, "assets/aa/bb/city/e.json"]);
  });

  test("a write to a deleted entry's key shows, and deleting that write hides the key again", async () => {
    const f = await fallenBack();
    await f.put(ZIP, zipOf("a.json"));
    expect((await f.put(ENTRY, "refused")).status).toBe(409);
    await f.json("DELETE", ENTRY);
    expect((await f.put(ENTRY, "own")).status).toBe(200);
    expect(await (await f.get(ENTRY)).text()).toBe("own");
    expect(await names(f)).toEqual([ZIP, ENTRY]);
    await f.json("DELETE", ENTRY);
    expect((await f.get(ENTRY)).status).toBe(404);
    expect(await names(f)).toEqual([ZIP]);
  });

  test("shows its entries after an archive of its name was deleted", async () => {
    const f = await fallenBack();
    await f.put(ZIP, zipOf("a.json"));
    expect((await f.json("DELETE", ZIP)).status).toBe(204);
    await f.put(ZIP, zipOf("a.json"));
    expect((await f.get(ENTRY)).status).toBe(200);
    expect(await names(f)).toEqual([ZIP, ENTRY]);
  });

  test("keeps an entry that was deleted while the bucket had no upstream", async () => {
    const f = await fallenBack();
    await f.compat.updateBucket("p1", media, { upstream: null });
    await f.put(ZIP, zipOf("a.json"));
    expect((await f.json("DELETE", ENTRY)).status).toBe(204);
    expect((await f.get(ENTRY)).status).toBe(200);
    expect(await names(f)).toEqual([ZIP, ENTRY]);
  });

  test("decides its own content, whatever the upstream has", async () => {
    server.put("assets/aa/bb/city/stale.json", "stale");
    server.put("assets/aa/bb/other.txt", "o");
    const f = await fallenBack();
    await f.put("assets/aa/bb/city.zip", zipOf("a.json"));
    expect((await f.get("assets/aa/bb/city/a.json")).status).toBe(200);
    expect((await f.get("assets/aa/bb/city/stale.json")).status).toBe(404);
    expect((await f.anyone("assets/aa/bb/city/stale.json")).status).toBe(404);
    expect((await f.get("assets/aa/bb/other.txt")).status).toBe(200);
  });

  test("decides it too when another file came first in the folder, and after it is deleted by its asset", async () => {
    server.put("assets/aa/bb/two/a.json", "private");
    const f = await fallenBack();
    await f.put("assets/aa/bb/one.zip", zipOf("a.json"));
    await f.put("assets/aa/bb/two.zip", zipOf("b.json"), { "x-goog-acl": "private" });
    const statuses = async () => [(await f.anyone("assets/aa/bb/two/a.json")).status, (await f.get("assets/aa/bb/two/a.json")).status];
    expect(await statuses()).toEqual([404, 404]);
    const [asset] = [...f.metadata.assets.values()].filter((a) => a.filename === "two.zip");
    await f.compat.imports.enqueue(media, ["assets/aa/bb/two.zip" as ObjectKey], 0, false);
    Object.assign([...f.compat.imports.rows.values()].find((r) => r.key === "assets/aa/bb/two.zip")!, { state: "done", assetId: asset.id });
    f.metadata.assets.set(asset.id, { ...asset, access: "restricted" } as typeof asset);
    expect(await statuses()).toEqual([404, 200]);
    await f.deps.writes.deleteAsset({ asset });
    expect(await statuses()).toEqual([404, 404]);
  });

  test.each([["first", []], ["second", ["assets/aa/bb/one.txt"]]])("decides the single file it is named after, written %s in its folder", async (_, before) => {
    const FILE = "assets/aa/bb/report.pdf";
    server.put(FILE, "private");
    const f = await fallenBack();
    for (const key of before) await f.put(key, "x");
    await f.put(`${FILE}.zip`, zipOf("other.txt"), { "x-goog-acl": "private" });
    expect([(await f.anyone(FILE)).status, (await f.get(FILE)).status]).toEqual([404, 404]);
    const [asset] = [...f.metadata.assets.values()].filter((a) => a.filename === "report.pdf.zip");
    await f.compat.imports.enqueue(media, [`${FILE}.zip` as ObjectKey], 0, false);
    Object.assign([...f.compat.imports.rows.values()].find((r) => r.key === `${FILE}.zip`)!, { state: "done", assetId: asset.id });
    expect([(await f.anyone(FILE)).status, (await f.get(FILE)).status]).toEqual([404, 200]);
    expect(f.queued()).toEqual([`${FILE}.zip`]);
    await f.deps.writes.deleteAsset({ asset });
    expect((await f.get(FILE)).status).toBe(404);
  });

  test("deleted by its key hides the single file it is named after", async () => {
    server.put("assets/aa/bb/report.pdf", "private");
    const f = await fallenBack();
    await f.put("assets/aa/bb/report.pdf.zip", zipOf("other.txt"));
    expect((await f.json("DELETE", "assets/aa/bb/report.pdf.zip")).status).toBe(204);
    expect((await f.get("assets/aa/bb/report.pdf")).status).toBe(404);
  });

  test.each([
    ["docs/report.pdf", "key"], ["docs/report.pdf", "asset"], ["assets/aa/bb/deep/report.pdf", "key"], ["assets/aa/bb/deep/report.pdf", "asset"],
  ])("hides only itself when it is not directly in a mounted folder: %s, deleted by its %s", async (file, by) => {
    server.put(file, "its own");
    const f = await fallenBack();
    await f.put(`${file}.zip`, zipOf("other.txt"));
    if (by === "key") await f.json("DELETE", `${file}.zip`);
    else await f.deps.writes.deleteAsset({ asset: [...f.metadata.assets.values()].find((a) => a.filename === "report.pdf.zip")! });
    expect((await f.get(`${file}.zip`)).status).toBe(404);
    expect((await f.get(file)).status).toBe(200);
  });

  test("alone decides that content: another file of the same name, or a .ZIP the source never unpacked, does not", async () => {
    server.put("assets/aa/bb/photo/x.txt", "x");
    server.put("assets/aa/cc/town/x.txt", "x");
    const f = await fallenBack();
    await f.put("assets/aa/bb/photo.jpg", "jpeg");
    await f.put("assets/aa/cc/town.ZIP", zipOf("a.json"));
    expect((await f.get("assets/aa/bb/photo/x.txt")).status).toBe(200);
    expect((await f.get("assets/aa/cc/town/x.txt")).status).toBe(200);
    await f.json("DELETE", "assets/aa/cc/town.ZIP");
    expect((await f.get("assets/aa/cc/town/x.txt")).status).toBe(200);
    expect((await f.get("assets/aa/cc/town.ZIP")).status).toBe(404);
  });

  test("and was imported lets the upstream show files Serve cannot read out of it, as open as the archive", async () => {
    server.put("assets/aa/bb/city/a.json", "{}");
    const f = await fallenBack();
    await f.put("assets/aa/bb/city.7z", "7z", { "x-goog-acl": "public-read" });
    expect((await f.get("assets/aa/bb/city/a.json")).status).toBe(404);
    const [asset] = [...f.metadata.assets.values()].filter((a) => a.filename === "city.7z");
    const key = "assets/aa/bb/city.7z" as ObjectKey;
    await f.compat.imports.enqueue(media, [key], 0, false);
    Object.assign([...f.compat.imports.rows.values()].find((r) => r.key === key)!, { state: "done", assetId: asset.id });
    expect((await f.get("assets/aa/bb/city/a.json")).status).toBe(200);
    expect((await f.anyone("assets/aa/bb/city/a.json")).status).toBe(200);
    f.metadata.assets.set(asset.id, { ...asset, access: "restricted" } as typeof asset);
    expect((await f.get("assets/aa/bb/city/a.json")).status).toBe(200);
    expect((await f.anyone("assets/aa/bb/city/a.json")).status).toBe(404);
  });

  test.each(["S3", "GCS"])("and is restricted keeps such a file restricted when it is copied onto itself over %s", async (api) => {
    const file = "assets/aa/bb/city/a.json";
    server.put(file, "{}");
    const f = await fallenBack();
    await f.put("assets/aa/bb/city.7z", "7z", { "x-goog-acl": "private" });
    const [asset] = [...f.metadata.assets.values()].filter((a) => a.filename === "city.7z");
    const key = "assets/aa/bb/city.7z" as ObjectKey;
    await f.compat.imports.enqueue(media, [key], 0, false);
    Object.assign([...f.compat.imports.rows.values()].find((r) => r.key === key)!, { state: "done", assetId: asset.id });
    expect((await f.anyone(file)).status).toBe(404);
    const copied = api === "S3"
      ? await f.s3("PUT", file, { "x-amz-copy-source": `/media/${file}`, "x-amz-metadata-directive": "REPLACE", "Content-Type": "application/json" })
      : await f.json("POST", file, { query: `/copyTo/b/media/o/${encodeURIComponent(file)}` });
    expect(copied.status).toBe(200);
    server.objects.clear();
    expect(await (await f.get(file)).text()).toBe("{}");
    expect((await f.anyone(file)).status).toBe(404);
  });
});

describe("an upstream that cannot answer", () => {
  test("is a retryable error, never a missing object, and its words go nowhere", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await fallenBack();
    server.be((_, res) => void res.writeHead(403, { "x-amz-meta-leak": "upstream-says" }).end());
    expect((await f.json("DELETE", PHOTO, { query: "?ifGenerationNotMatch=0" })).status).toBe(503);
    const answers = [await f.get(PHOTO), await f.s3("GET", PHOTO), await f.anyone(PHOTO)];
    expect(answers.map((r) => [r.status, r.headers.get("Retry-After")])).toEqual([[503, "1"], [503, "1"], [503, "1"]]);
    for (const res of answers) expect(await res.text()).not.toMatch(/upstream-says|127\.0\.0\.1|upstream-secret/);
    expect(errors.mock.calls.flat().join(" ")).toMatch(/upstream old: head failed: refused \(403\)/);
    expect(errors.mock.calls.flat().join(" ")).not.toMatch(/upstream-secret|127\.0\.0\.1/);
  });

  test("between the head and the read is 502 or 503, not a cut body", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    photo();
    const f = await fallenBack();
    server.be((req, res) => (req.method === "HEAD" ? server.honest(req, res) : void res.writeHead(500).end()));
    expect([(await f.get(PHOTO)).status, (await f.s3("GET", PHOTO)).status, (await f.anyone(PHOTO)).status]).toEqual([502, 503, 502]);
  });

  test("a redirect is not followed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await fallenBack();
    server.be((_, res) => void res.writeHead(302, { Location: "/old/elsewhere" }).end());
    expect((await f.get(PHOTO)).status).toBe(503);
    expect(server.requests.map((r) => r.path)).toEqual([`/old/${PHOTO}`]);
  });

  test("a profile the operator took away is an outage, and no setting at all is off", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    photo();
    const f = await fallenBack();
    await f.compat.updateBucket("p1", media, { upstream: "gone" });
    expect([(await f.get(PHOTO)).status, (await f.anyone(PHOTO)).status]).toEqual([503, 503]);
    f.deps.compatUpstreams = null;
    expect([(await f.get(PHOTO)).status, (await f.anyone(PHOTO)).status]).toEqual([404, 404]);
  });

  test("a profile of another project is no profile", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    photo();
    const f = await fallenBack();
    f.deps.compatUpstreams = server.upstreams({ projectId: "p2" });
    expect((await f.get(PHOTO)).status).toBe(503);
    expect(server.requests).toEqual([]);
  });

  test("a HEAD opens no body that is left open", async () => {
    photo();
    const f = await fallenBack();
    let open = 0;
    server.be((req, res) => {
      if (req.method === "HEAD") return server.honest(req, res);
      open++;
      res.on("close", () => { open--; });
      res.writeHead(200, headersOf({ bytes: Buffer.alloc(10) , headers: { ETag: headersOf({ bytes: Buffer.from("0123456789") }).ETag } }));
      res.write("0");
    });
    for (const res of [await f.get(PHOTO, {}, "HEAD"), await f.anyone(PHOTO, { method: "HEAD" }), await f.s3("HEAD", PHOTO)]) expect(res.status).toBe(200);
    await vi.waitFor(() => expect(open).toBe(0));
  });
});

test("a hit queues the original, not the files beside it, and a failed queue fails no read", async () => {
  photo();
  server.put("assets/aa/bb/city/a.json", "{}");
  server.put("loose.txt", "l");
  const f = await fallenBack();
  for (const key of [PHOTO, "assets/aa/bb/city/a.json", "loose.txt", PHOTO, "none"]) await f.get(key);
  expect(f.queued()).toEqual([PHOTO, "loose.txt"]);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(f.compat.imports, "enqueue").mockRejectedValue(new Error("no database"));
  expect((await f.get(PHOTO)).status).toBe(200);
});

test("the hashes a GCS upstream declares are the object's own", async () => {
  server.put("g", "x", { headers: { ETag: '"CK"', "x-goog-hash": "crc32c=AAAABQ==,md5=ndTkYSaMgDT1yFZOFVxnpg==" } });
  const f = await fallenBack();
  expect(await (await f.json("GET", "g")).json()).toMatchObject({ md5Hash: "ndTkYSaMgDT1yFZOFVxnpg==", crc32c: "AAAABQ==" });
  expect((await f.s3("HEAD", "g")).headers.get("ETag")).toBe(`"${hexOf(Buffer.from("ndTkYSaMgDT1yFZOFVxnpg==", "base64"))}"`);
});

