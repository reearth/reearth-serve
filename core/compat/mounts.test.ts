import { describe, expect, test, vi } from "vitest";
import { BUCKET, bodyOf, deflated, k, meta, mountFixture, seeded, shuffled, stored, written, zipOf, type MountFixture } from "../../adapters/memory/mount-fixture";
import { writeZip } from "../../adapters/memory/zip";
import { updateAsset } from "../asset/usecase/update-asset";
import { uploadVersion } from "../asset/usecase/upload-version";
import { deleteVersion } from "../asset/usecase/delete-version";
import type { RangeRequest } from "../file/stream";
import { entryTableKey } from "./mount-archive";
import { createArchiveCache } from "../archive";
import { objectLayer } from "./layer";
import type { BucketName, CredentialId, FolderKey } from "./model";

const F = "assets/ab/cdef/";
const VIEWER = { kind: "service" as const, id: "c1" as CredentialId, grant: { projectId: "p1", bucket: BUCKET as BucketName, role: "viewer" as const }, revokedAt: null };
const NO_KEY = { ok: false, error: { code: "no_such_key" } };
const CONFLICT = { ok: false, error: { code: "conflict" } };
const DONE = { ok: true, value: undefined };

async function read(f: MountFixture, key: string, range: RangeRequest | null = null) {
  const opened = await f.viewer.open(BUCKET, k(key));
  if (!opened.ok) return opened.error.code;
  const located = await opened.value.locate({ range, ifRange: undefined });
  if (!located) return "gone";
  if ("refused" in located) return located.refused;
  const body = located.file.body as ReadableStream<Uint8Array<ArrayBuffer>>;
  return new Response(located.contentEncoding === "gzip" ? body.pipeThrough(new DecompressionStream("gzip")) : body).text();
}

async function listed(f: MountFixture, prefix = "", delimiter: "/" | null = null) {
  const page = await f.viewer.list(BUCKET, { prefix, delimiter, startOffset: null, endOffset: null, pageToken: null, maxResults: 1000 });
  if (!page.ok) return page.error.code;
  return [...page.value.objects.map((o) => o.key as string), ...page.value.prefixes];
}

const rootOf = (f: MountFixture) => {
  const [asset] = f.assets();
  const version = [...f.versions.versions.values()].filter((v) => v.assetId === asset.id).sort((a, b) => b.version - a.version)[0];
  return version ? `assets/${asset.id}/v/${version.id}` : `assets/${asset.id}`;
};

describe("a first write in a folder", () => {
  test("binds the folder to an asset with that filename, and the key reads back", async () => {
    const f = await mountFixture();
    const put = await f.put(`${F}photo.jpg`, "jpeg", { contentType: "image/jpeg", userMeta: { a: "b" } });
    expect(put).toMatchObject({ key: `${F}photo.jpg`, size: 4, userMeta: { a: "b" } });
    expect(f.bindings()).toEqual([`folder ${F}`]);
    expect(f.assets().map((a) => a.filename)).toEqual(["photo.jpg"]);
    expect(await f.viewer.head(BUCKET, k(`${F}photo.jpg`))).toEqual({ ok: true, value: put });
    expect(await read(f, `${F}photo.jpg`)).toBe("jpeg");
    expect(await listed(f)).toEqual([`${F}photo.jpg`]);
  });

  test.each(["top.txt", "assets/x.txt", "assets/ab/x.txt", `${F}deep/x.txt`, "assets//x/y.txt", "other/ab/cd/x.txt"])(
    "%s lies in no folder's first level and binds its own key", async (key) => {
      const f = await mountFixture();
      await f.put(key, "x");
      expect(f.bindings()).toEqual([`object ${key}`]);
      expect(await read(f, key)).toBe("x");
    },
  );

  test("the folder's own key and a folder with no original hold nothing", async () => {
    const f = await mountFixture();
    expect(await f.editor.put(BUCKET, k(F), meta(), bodyOf(""))).toMatchObject(CONFLICT);
    await f.put(`${F}a.zip`, zipOf("x.txt"));
    expect(await f.editor.put(BUCKET, k(F), meta(), bodyOf(""))).toMatchObject(CONFLICT);
    expect(await f.viewer.head(BUCKET, k(F))).toEqual(NO_KEY);
    expect(f.assets()).toHaveLength(1);
  });

  test("a bucket without a mount rule binds every key by itself", async () => {
    const f = await mountFixture({ mount: null });
    await f.put(`${F}a.zip`, zipOf("x.txt"));
    expect(f.bindings()).toEqual([`object ${F}a.zip`]);
    expect(await f.viewer.head(BUCKET, k(`${F}a/x.txt`))).toEqual(NO_KEY);
    expect(await listed(f)).toEqual([`${F}a.zip`]);
  });
});

describe("later writes in a bound folder", () => {
  test("the original's key makes a new version, with the new version's entries at a higher generation", async () => {
    const f = await mountFixture();
    const one = await f.put(`${F}a.zip`, zipOf("a/old.txt", "a/both.txt"));
    const before = written(await f.viewer.head(BUCKET, k(`${F}a/both.txt`)));
    expect(before.generation).toBe(one.generation);
    const two = await f.put(`${F}a.zip`, zipOf("a/new.txt", "a/both.txt"));
    expect(two.generation).toBeGreaterThan(one.generation);
    expect(f.assets()).toHaveLength(1);
    expect(f.bindings()).toEqual([`folder ${F}`]);
    expect(await listed(f)).toEqual([`${F}a.zip`, `${F}a/both.txt`, `${F}a/new.txt`]);
    expect(await f.viewer.head(BUCKET, k(`${F}a/old.txt`))).toEqual(NO_KEY);
    expect(written(await f.viewer.head(BUCKET, k(`${F}a/both.txt`))).generation).toBe(two.generation);
  });

  test("another key binds itself and is served before an entry of a later version", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    await f.put(`${F}note.txt`, "note");
    await f.put(`${F}a/extra.txt`, "mine");
    expect(f.bindings()).toEqual([`folder ${F}`, `object ${F}a/extra.txt`, `object ${F}note.txt`]);
    await f.put(`${F}a.zip`, zipOf("a/x.txt", "a/extra.txt"));
    expect(await read(f, `${F}a/extra.txt`)).toBe("mine");
    expect(await listed(f)).toEqual([`${F}a.zip`, `${F}a/extra.txt`, `${F}a/x.txt`, `${F}note.txt`]);
    await f.put(`${F}a/extra.txt`, "mine again");
    expect(await read(f, `${F}a/extra.txt`)).toBe("mine again");
    expect(await f.editor.delete(BUCKET, k(`${F}a/extra.txt`))).toEqual(DONE);
    expect(await read(f, `${F}a/extra.txt`)).toBe("body of a/extra.txt");
  });

  test("an entry's key is refused with a conflict and nothing changes", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    const rows = f.bindings();
    for (const over of [{}, { ifGenerationMatch: 0 }, { ifGenerationMatch: 5 }, { access: "public" as const }]) {
      expect(await f.editor.put(BUCKET, k(`${F}a/x.txt`), meta(over), bodyOf("mine"))).toMatchObject(CONFLICT);
      expect(await f.uploads.begin(BUCKET, k(`${F}a/x.txt`), meta(over))).toMatchObject(CONFLICT);
    }
    expect(f.bindings()).toEqual(rows);
    expect(f.assets()).toHaveLength(1);
    expect(f.compat.uploads.size).toBe(0);
    expect(await read(f, `${F}a/x.txt`)).toBe("body of a/x.txt");
  });

  test("a crafted entry name cannot hold a key beside the archive", async () => {
    const f = await mountFixture();
    await f.put(`${F}one.zip`, zipOf("a/../../status.json", "x/../../two.zip", "x/../../two/data.json", "in.txt"));
    expect(await listed(f)).toEqual([`${F}one.zip`, `${F}one/in.txt`]);
    await f.put(`${F}status.json`, "the application's");
    expect(await f.editor.delete(BUCKET, k(`${F}status.json`))).toEqual(DONE);
    expect(await f.viewer.head(BUCKET, k(`${F}status.json`))).toEqual(NO_KEY);
  });

  test("ifGenerationMatch guards the original", async () => {
    const f = await mountFixture();
    const refused = { ok: false, error: { code: "precondition_failed" } };
    expect(await f.editor.put(BUCKET, k(`${F}a.txt`), meta({ ifGenerationMatch: 7 }), bodyOf("1"))).toEqual(refused);
    const one = await f.put(`${F}a.txt`, "1", { ifGenerationMatch: 0 });
    expect(await f.editor.put(BUCKET, k(`${F}a.txt`), meta({ ifGenerationMatch: 0 }), bodyOf("2"))).toEqual(refused);
    await f.put(`${F}a.txt`, "2", { ifGenerationMatch: one.generation });
    expect(await read(f, `${F}a.txt`)).toBe("2");
  });
});

describe("rows bound before the bucket's folders were mounted", () => {
  test("keep their keys: one per file of the folder, and one at the folder's own key", async () => {
    const f = await mountFixture({ mount: null });
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    await f.put(`${F}a/x.txt`, "extracted");
    await f.put("assets/ab/other/", "");
    const bucket = f.compat.buckets.get(BUCKET)!;
    f.compat.buckets.set(BUCKET, { ...bucket, mount: { prefix: "assets/", depth: 2, strip: "skip-top" } });

    expect(await listed(f)).toEqual([`${F}a.zip`, `${F}a/x.txt`, "assets/ab/other/"]);
    expect(await read(f, `${F}a/x.txt`)).toBe("extracted");
    await f.put(`${F}a.zip`, zipOf("a/y.txt"));
    expect(f.bindings()).toEqual([`object ${F}a.zip`, `object ${F}a/x.txt`, "object assets/ab/other/"]);
    await f.put("assets/ab/other/", "still an object");
    await f.put("assets/ab/other/z.txt", "beside it");
    expect(f.bindings()).toContain("object assets/ab/other/z.txt");
    expect(await listed(f, "assets/ab/other/")).toEqual(["assets/ab/other/", "assets/ab/other/z.txt"]);
  });
});

describe("racing writers", () => {
  function held(content: string | Uint8Array) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const body = bodyOf(content);
    const stream = body.stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ start: () => gate }));
    return { body: { ...body, stream }, release };
  }
  const BUSY = { ok: false, error: { code: "busy" } };

  test("two first writes of one key make one asset", async () => {
    const f = await mountFixture();
    const slow = held("slow");
    const winner = f.editor.put(BUCKET, k(`${F}a.txt`), meta(), slow.body);
    await vi.waitFor(() => expect(f.bindings()).toEqual([`folder ${F}`]));
    expect(await f.editor.put(BUCKET, k(`${F}a.txt`), meta(), bodyOf("fast"))).toEqual(BUSY);
    expect(f.bindings()).toEqual([`folder ${F}`]);
    slow.release();
    written(await winner);
    expect(f.assets()).toHaveLength(1);
    await f.put(`${F}a.txt`, "fast");
    expect(f.assets()).toHaveLength(1);
  });

  test("two first writes of one folder make one original; the second key binds itself on its retry", async () => {
    const f = await mountFixture();
    const slow = held(zipOf("a/x.txt"));
    const winner = f.editor.put(BUCKET, k(`${F}a.zip`), meta(), slow.body);
    await vi.waitFor(() => expect(f.bindings()).toEqual([`folder ${F}`]));
    expect(await f.editor.put(BUCKET, k(`${F}b.txt`), meta(), bodyOf("b"))).toEqual(BUSY);
    slow.release();
    written(await winner);
    await f.put(`${F}b.txt`, "b");
    expect(f.bindings()).toEqual([`folder ${F}`, `object ${F}b.txt`]);
  });

  test("many concurrent first writes never leave two assets on one key", async () => {
    const f = await mountFixture();
    const keys = [`${F}a.txt`, `${F}b.txt`, `${F}a.txt`, `${F}c/d.txt`, `${F}b.txt`, `${F}a.txt`];
    const settled = async (key: string) => {
      for (let tries = 0; tries < 100; tries++) {
        if ((await f.editor.put(BUCKET, k(key), meta(), bodyOf(key))).ok) return;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      throw new Error(`${key} never got its turn`);
    };
    await Promise.all(keys.map(settled));
    expect(f.assets().map((a) => a.filename).sort()).toEqual(["a.txt", "b.txt", "d.txt"]);
    expect(await listed(f)).toEqual([`${F}a.txt`, `${F}b.txt`, `${F}c/d.txt`]);
    expect(f.bindings()).toHaveLength(3);
  });

  test("a delete of the original waits for a write of it", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.txt`, "1");
    const slow = held("2");
    const write = f.editor.put(BUCKET, k(`${F}a.txt`), meta(), slow.body);
    await vi.waitFor(() => expect([...f.compat.bindings.values()][0].lease).not.toBeNull());
    expect(await f.editor.delete(BUCKET, k(`${F}a.txt`))).toEqual(BUSY);
    slow.release();
    written(await write);
    expect(await f.editor.delete(BUCKET, k(`${F}a.txt`))).toEqual(DONE);
    expect(f.assets()).toHaveLength(0);
  });

  test("a failed first write lets go of the folder and the key", async () => {
    const f = await mountFixture();
    const short = { stream: bodyOf("abc").stream, size: 5 };
    expect(await f.editor.put(BUCKET, k(`${F}a.txt`), meta(), short)).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.bindings()).toEqual([]);
    await f.put(`${F}b.txt`, "b");
    expect(f.bindings()).toEqual([`folder ${F}`]);
  });

  test.each([["before", false], ["after", true]])("a bind that fails %s it is stored leaves no asset without its folder", async (_, stored) => {
    const f = await mountFixture();
    const bind = f.compat.bind.bind(f.compat);
    vi.spyOn(f.compat, "bind").mockImplementationOnce(async (...args) => {
      if (stored) await bind(...args);
      throw new Error("the database went away");
    });
    await expect(f.editor.put(BUCKET, k(`${F}a.txt`), meta(), bodyOf("one"))).rejects.toThrow("the database went away");
    expect(f.assets()).toHaveLength(stored ? 1 : 0);
    expect(f.bindings()).toEqual(stored ? [`folder ${F}`] : []);
    expect(await read(f, `${F}a.txt`)).toBe(stored ? "one" : "no_such_key");
    await f.put(`${F}a.txt`, "two");
    expect(await read(f, `${F}a.txt`)).toBe("two");
  });

  test("a writer that finds the folder's asset gone leaves alone what another writer bound meanwhile", async () => {
    const f = await mountFixture();
    await f.put(`${F}one.txt`, "1");
    const claim = f.compat.claim.bind(f.compat);
    let raced = false;
    vi.spyOn(f.compat, "claim").mockImplementation(async (...args) => {
      const answer = await claim(...args);
      if (args[1] === F && !raced) {
        raced = true;
        f.metadata.assets.delete(f.assets()[0].id);
        await f.put(`${F}two.txt`, "2");
      }
      return answer;
    });
    await f.put(`${F}third.txt`, "3");
    expect(raced).toBe(true);
    expect(await read(f, `${F}two.txt`)).toBe("2");
    expect(await listed(f)).toEqual([`${F}third.txt`, `${F}two.txt`]);
  });

  test("a folder whose asset is gone is bound afresh", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.txt`, "1");
    f.metadata.assets.delete(f.assets()[0].id);
    expect(await f.viewer.head(BUCKET, k(`${F}a.txt`))).toEqual(NO_KEY);
    expect(await listed(f)).toEqual([]);
    await f.put(`${F}b.txt`, "2");
    expect(f.bindings()).toEqual([`folder ${F}`]);
    expect(await listed(f)).toEqual([`${F}b.txt`]);
  });
});

describe("resumable writes", () => {
  const NONE = { crc32c: null, md5: null };
  async function upload(f: MountFixture, key: string, content: Uint8Array) {
    const begun = await f.uploads.begin(BUCKET, k(key), meta());
    if (!begun.ok) throw new Error(begun.error.code);
    const half = Math.floor(content.length / 2);
    expect(await f.uploads.append(begun.value, BUCKET, { start: 0, size: half, total: null }, bodyOf(content.slice(0, half)).stream, NONE))
      .toMatchObject({ ok: true, value: { kind: "incomplete" } });
    return () => f.uploads.append(begun.value, BUCKET, { start: half, size: content.length - half, total: content.length }, bodyOf(content.slice(half)).stream, NONE);
  }

  test("bind a folder, then make a new version of its original", async () => {
    const f = await mountFixture();
    const first = await (await upload(f, `${F}a.zip`, zipOf("a/x.txt")))();
    expect(first).toMatchObject({ ok: true, value: { kind: "committed", info: { key: `${F}a.zip` } } });
    expect(f.bindings()).toEqual([`folder ${F}`]);
    expect(await read(f, `${F}a/x.txt`)).toBe("body of a/x.txt");
    expect(await (await upload(f, `${F}a.zip`, zipOf("a/y.txt")))()).toMatchObject({ ok: true });
    expect(f.assets()).toHaveLength(1);
    expect(await listed(f)).toEqual([`${F}a.zip`, `${F}a/y.txt`]);
  });

  test("a key that became an entry while its chunks arrived ends the session with a conflict", async () => {
    const f = await mountFixture();
    const finish = await upload(f, `${F}a/x.txt`, new Uint8Array(8));
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    expect(await finish()).toMatchObject(CONFLICT);
    expect([...f.compat.uploads.values()][0].phase).toMatchObject({ state: "failed", error: { code: "conflict" } });
    expect(f.assets()).toHaveLength(1);
  });

  test("a commit whose folder claim was taken over publishes nothing", async () => {
    const f = await mountFixture();
    const finish = await upload(f, `${F}a.txt`, new Uint8Array(8));
    const publish = f.compat.publish.bind(f.compat);
    vi.spyOn(f.compat, "publish").mockImplementationOnce((p) => {
      expect(p.hold).toMatchObject({ kind: "claim", key: F });
      f.compat.bindings.clear();
      return publish(p);
    });
    expect(await finish()).toEqual({ ok: false, error: { code: "busy" } });
    expect(f.assets()).toHaveLength(0);
    expect(await finish()).toMatchObject({ ok: true });
    expect(f.bindings()).toEqual([`folder ${F}`]);
  });

  test("a commit whose folder lease was lost publishes nothing", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.txt`, "1");
    const finish = await upload(f, `${F}a.txt`, new Uint8Array(8));
    const publish = f.compat.publish.bind(f.compat);
    vi.spyOn(f.compat, "publish").mockImplementationOnce((p) => {
      expect(p.hold).toMatchObject({ kind: "lease", key: F });
      [...f.compat.bindings.values()][0].lease = null;
      return publish(p);
    });
    expect(await finish()).toEqual({ ok: false, error: { code: "busy" } });
    expect(await read(f, `${F}a.txt`)).toBe("1");
  });
});

describe("deletes", () => {
  test("every order of deleting a listed folder ends with nothing left and no error", async () => {
    const rnd = seeded(11);
    for (let trial = 0; trial < 40; trial++) {
      const f = await mountFixture();
      await f.put(`${F}a.zip`, zipOf("a/x.txt", "a/b/y.txt"));
      await f.put(`${F}note.txt`, "beside");
      await f.put("assets/ab/cdeg/keep.txt", "keep");
      const keys = await listed(f, F) as string[];
      expect(keys).toHaveLength(4);
      for (const key of shuffled(keys, rnd)) expect(await f.editor.delete(BUCKET, k(key))).toEqual(DONE);
      expect(f.assets().map((a) => a.filename)).toEqual(["keep.txt"]);
      expect(await listed(f)).toEqual(["assets/ab/cdeg/keep.txt"]);
    }
  });

  test("deleting an entry, the folder's key or an unknown key changes nothing", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    for (const key of [`${F}a/x.txt`, F, `${F}none`, "assets/zz/zz/none"]) expect(await f.editor.delete(BUCKET, k(key))).toEqual(DONE);
    expect(await read(f, `${F}a/x.txt`)).toBe("body of a/x.txt");
    expect(await f.viewer.delete(BUCKET, k(`${F}a/x.txt`))).toEqual({ ok: false, error: { code: "forbidden" } });
  });

  test("a deleted folder takes a new original of another name", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    await f.editor.delete(BUCKET, k(`${F}a.zip`));
    expect(await f.viewer.head(BUCKET, k(`${F}a/x.txt`))).toEqual(NO_KEY);
    await f.put(`${F}b.zip`, zipOf("b/y.txt"));
    expect(await listed(f)).toEqual([`${F}b.zip`, `${F}b/y.txt`]);
  });
});

describe("an entry", () => {
  test("has its size, its type by name, the version's generation and no hashes", async () => {
    const f = await mountFixture();
    const zip = await f.put(`${F}a.zip`, writeZip([deflated("a/data.geojson", "{}".repeat(500))]), { userMeta: { x: "y" } });
    const info = written(await f.viewer.head(BUCKET, k(`${F}a/data.geojson`)));
    expect(info).toMatchObject({
      key: `${F}a/data.geojson`, size: 1000, contentType: "application/geo+json", contentEncoding: null, generation: zip.generation,
      hashes: null, userMeta: {}, created: zip.created,
    });
    expect(info.etag).not.toBe(zip.etag);
  });

  test("is read in place, stored or deflated, whole or in part", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, writeZip([stored("a/s.txt", "0123456789"), deflated("a/d.txt", "abc".repeat(100)), stored("a/empty", "")]));
    expect(await read(f, `${F}a/s.txt`)).toBe("0123456789");
    expect(await read(f, `${F}a/s.txt`, { kind: "from", first: 2, last: 4 })).toBe("234");
    expect(await read(f, `${F}a/d.txt`)).toBe("abc".repeat(100));
    expect(await read(f, `${F}a/empty`)).toBe("");
    expect((await f.storage.list(`${rootOf(f)}/files/`)).keys).toEqual([]);
  });

  test("Serve cannot decode is listed, and its read is refused", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, writeZip([{ ...stored("a/locked", "x"), flags: 1 }, { ...stored("a/lzma", "x"), method: 14 }]));
    expect(await listed(f, F)).toEqual([`${F}a.zip`, `${F}a/locked`, `${F}a/lzma`]);
    for (const key of ["a/locked", "a/lzma"]) expect(await read(f, `${F}${key}`)).toBe(501);
  });

  test.each(["a.7z", "a.ZIP", "a.txt", "a"])("of %s does not exist", async (name) => {
    const f = await mountFixture();
    await f.put(`${F}${name}`, zipOf("a/x.txt"));
    expect(await listed(f)).toEqual([`${F}${name}`]);
    expect(await f.viewer.head(BUCKET, k(`${F}a/x.txt`))).toEqual(NO_KEY);
  });

  test("of a .zip that is no zip does not exist, and the original still reads", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, "not a zip");
    expect(await listed(f)).toEqual([`${F}a.zip`]);
    expect(await read(f, `${F}a/x.txt`)).toBe("no_such_key");
    expect(await read(f, `${F}a.zip`)).toBe("not a zip");
  });

  test("reads the same, under the same tag, once the original is stored by its hash", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt", "a/y.txt"));
    const tagOf = async () => {
      const opened = await f.viewer.open(BUCKET, k(`${F}a/x.txt`));
      const located = opened.ok ? await opened.value.locate({ range: null, ifRange: undefined }) : null;
      return located && "file" in located ? located.file.etag : null;
    };
    const [names, text, tag] = [await listed(f), await read(f, `${F}a/x.txt`), await tagOf()];
    const [asset] = f.assets();
    const [from, blobKey] = [`${rootOf(f)}/a.zip`, "blobs/ws1/hash/1"];
    const original = (await f.storage.get(from))!;
    await f.storage.put(blobKey, original.body as ReadableStream<Uint8Array>, "application/zip", original.size);
    await f.storage.delete(from);
    f.metadata.assets.set(asset.id, { ...asset, blobKey, storeEtag: original.etag });
    expect([await listed(f), await read(f, `${F}a/x.txt`), await tagOf()]).toEqual([names, text, tag]);
    expect(text).toBe("body of a/x.txt");
    expect(tag).not.toBeNull();
    f.metadata.assets.set(asset.id, { ...asset, blobKey, storeEtag: '"another-tag"' });
    expect(await tagOf()).toContain("another-tag");
  });

  test("follows a version pinned over the REST API, and the last one left when a version is deleted", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/1.txt"));
    await f.put(`${F}a.zip`, zipOf("a/2.txt"));
    await f.put(`${F}a.zip`, zipOf("a/3.txt"));
    const [asset] = f.assets();
    const versions = [...f.versions.versions.values()].filter((v) => v.assetId === asset.id).sort((a, b) => a.version - b.version);
    await updateAsset(f.metadata, f.versions, asset.id, { activeVersionId: versions[0].id });
    expect(await listed(f, `${F}a/`)).toEqual([`${F}a/2.txt`]);
    await updateAsset(f.metadata, f.versions, asset.id, { activeVersionId: null });
    expect(await listed(f, `${F}a/`)).toEqual([`${F}a/3.txt`]);
    await deleteVersion(f.versions, f.deps.writes, asset.id, versions[1].id);
    expect(await listed(f, `${F}a/`)).toEqual([`${F}a/2.txt`]);
  });
});

describe("a version uploaded over the REST API under another filename", () => {
  async function replaced(first: [string, string | Uint8Array], name: string, content: string | Uint8Array) {
    const f = await mountFixture();
    await f.put(`${F}${first[0]}`, first[1]);
    const { stream, size } = bodyOf(content);
    await uploadVersion(f.metadata, f.deps.writes, f.storage, f.assets()[0].id, { name, type: "application/octet-stream", body: stream, size }, "http://x",
      { written: { applied: async () => false } });
    return f;
  }

  test("keeps the object's key and adds none, whatever its own name is", async () => {
    const f = await replaced(["a.zip", zipOf("a/1.txt")], "data.txt", "plain");
    expect(await listed(f)).toEqual([`${F}a.zip`]);
    expect(await read(f, `${F}a.zip`)).toBe("plain");
    expect(await read(f, `${F}a/1.txt`)).toBe("no_such_key");
    expect(await read(f, `${F}data.txt`)).toBe("no_such_key");
  });

  test("mounts the entries of an archive only under a key that ends in .zip", async () => {
    const zip = zipOf("a/2.txt");
    const under = await replaced(["a.zip", zipOf("a/1.txt")], "other.zip", zip);
    expect(await listed(under)).toEqual([`${F}a.zip`, `${F}a/2.txt`]);
    expect(await read(under, `${F}a/2.txt`)).toBe("body of a/2.txt");
    const plain = await replaced(["a.txt", "text"], "other.zip", zip);
    expect(await listed(plain)).toEqual([`${F}a.txt`]);
    expect(await read(plain, `${F}a/2.txt`)).toBe("no_such_key");
    expect(await plain.editor.delete(BUCKET, k(`${F}a.txt`))).toEqual(DONE);
    expect(await listed(plain)).toEqual([]);
  });
});

describe("the entry table", () => {
  const tableKey = (f: MountFixture) => entryTableKey(rootOf(f));

  async function rebooted(f: MountFixture) {
    const again = await mountFixture({ metadata: f.metadata, versions: f.versions, storage: f.storage, compat: f.compat });
    return { ...f, viewer: again.viewer, editor: again.editor };
  }

  test("is built at the first use, stored beside the version and read back by another process", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    expect(await f.storage.head(tableKey(f))).toBeNull();
    await listed(f);
    expect(await f.storage.head(tableKey(f))).not.toBeNull();
    const other = await rebooted(f);
    const get = vi.spyOn(f.storage, "get");
    const head = vi.spyOn(f.storage, "head");
    const put = vi.spyOn(f.storage, "put");
    expect(await listed(other)).toEqual([`${F}a.zip`, `${F}a/x.txt`]);
    expect(await listed(other)).toHaveLength(2);
    expect([get.mock.calls.length, head.mock.calls.length, put.mock.calls.length]).toEqual([1, 1, 0]);
  });

  test.each<[string, (bytes: Uint8Array) => Uint8Array]>([
    ["damaged", (b) => b.map((x, i) => (i === 40 ? x ^ 1 : x))],
    ["cut", (b) => b.slice(0, 50)],
    ["empty", () => new Uint8Array(0)],
  ])("that is %s is built again", async (_, damage) => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    await listed(f);
    const good = new Uint8Array(await new Response((await f.storage.get(tableKey(f)))!.body as ReadableStream).arrayBuffer());
    const bad = damage(good);
    await f.storage.put(tableKey(f), bodyOf(bad).stream, "x", bad.byteLength);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await listed(await rebooted(f))).toEqual([`${F}a.zip`, `${F}a/x.txt`]);
    warn.mockRestore();
    expect(new Uint8Array(await new Response((await f.storage.get(tableKey(f)))!.body as ReadableStream).arrayBuffer())).toEqual(good);
  });

  test("a mounted list refreshes the entry table while a signed upload can replace the original", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    const key = `${rootOf(f)}/a.zip`;
    Object.assign(f.assets()[0], { storeEtag: (await f.storage.head(key))!.etag, createdAt: Date.now() });
    expect(await listed(f)).toContain(`${F}a/x.txt`);
    const head = vi.spyOn(f.storage, "head");
    expect(await listed(f)).toContain(`${F}a/x.txt`);
    expect(head).toHaveBeenCalledTimes(1);
    head.mockClear();
    expect(await read(f, `${F}a/x.txt`)).toBe("body of a/x.txt");
    expect(head).not.toHaveBeenCalled();
    const other = zipOf("a/y.txt");
    await f.storage.put(key, bodyOf(other).stream, "application/zip", other.length);
    expect(await listed(f)).toEqual([`${F}a.zip`, `${F}a/y.txt`]);
    expect(await read(f, `${F}a/y.txt`)).toBe("body of a/y.txt");
  });

  test.each(["HEAD", "GET"])("%s sees a replaced mounted name without a prior list", async method => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    const key = `${rootOf(f)}/a.zip`;
    Object.assign(f.assets()[0], { storeEtag: (await f.storage.head(key))!.etag, createdAt: Date.now() });
    await listed(f);
    const other = zipOf("a/y.txt");
    await f.storage.put(key, bodyOf(other).stream, "application/zip", other.length);
    if (method === "HEAD") expect(await f.viewer.head(BUCKET, k(`${F}a/x.txt`))).toEqual(NO_KEY);
    expect(await read(f, `${F}a/y.txt`)).toBe("body of a/y.txt");
  });

  test("built for other bytes under the same key is not used", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    await listed(f);
    const other = zipOf("a/y.txt");
    await f.storage.put(`${rootOf(f)}/a.zip`, bodyOf(other).stream, "application/zip", other.byteLength);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await listed(await rebooted(f), `${F}a/`)).toEqual([`${F}a/y.txt`]);
    vi.restoreAllMocks();
  });

  test("goes with its asset, also when the asset goes while the table is stored", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    const put = f.storage.put.bind(f.storage);
    const key = tableKey(f);
    vi.spyOn(f.storage, "put").mockImplementation(async (...args) => {
      if (args[0] === key) await f.editor.delete(BUCKET, k(`${F}a.zip`));
      return put(...args);
    });
    await listed(f);
    expect(await f.storage.head(key)).toBeNull();
  });

  test("goes when the original upload is deleted while the table is stored, though the asset stays", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    const put = f.storage.put.bind(f.storage);
    const key = tableKey(f);
    vi.spyOn(f.storage, "put").mockImplementation(async (...args) => {
      if (args[0] === key) for (const a of f.assets()) f.metadata.assets.set(a.id, { ...a, originalDeleted: true });
      return put(...args);
    });
    await listed(f);
    expect(await f.storage.head(key)).toBeNull();
  });

  test("being built for one reader serves another, though the first one's reads are given up", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    const archives = { ...createArchiveCache(), storage: f.storage };
    let leave = () => {};
    const left = new Promise<never>((_, reject) => { leave = () => reject(new Error("the client has left")); });
    left.catch(() => {});
    const waiting = vi.fn(() => left);
    const givenUp = new Proxy(f.storage, { get: (on, name) => (name === "get" || name === "head" ? waiting : Reflect.get(on, name, on)) });
    const reader = (storage: typeof f.storage) => objectLayer({ ...f.deps, archives, storage }, VIEWER);
    const first = reader(givenUp).head(BUCKET, k(`${F}a/x.txt`)).catch((e: Error) => e);
    const second = reader(f.storage).head(BUCKET, k(`${F}a/x.txt`)).catch((e: Error) => e);
    await new Promise((resolve) => setTimeout(resolve, 20));
    leave();
    expect(await second).toMatchObject({ ok: true, value: { size: "body of a/x.txt".length } });
    await first;
  });

  test("that cannot be stored costs the reader nothing", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt"));
    vi.spyOn(f.storage, "put").mockRejectedValue(new Error("read-only"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await read(f, `${F}a/x.txt`)).toBe("body of a/x.txt");
    warn.mockRestore();
  });

  test("over the limit is a clear error for its entries and lists, and the original still reads, writes and deletes", async () => {
    const f = await mountFixture();
    const big = writeZip(Array.from({ length: 100_001 }, (_, i) => ({ name: `f${i}`, data: new Uint8Array(0) })));
    await f.put(`${F}a.zip`, big);
    const refused = { ok: false, error: { code: "not_implemented" } };
    expect(await f.viewer.head(BUCKET, k(`${F}a/f1`))).toMatchObject(refused);
    expect(await f.editor.put(BUCKET, k(`${F}note.txt`), meta(), bodyOf("x"))).toMatchObject(refused);
    expect(await listed(f, F)).toBe("not_implemented");
    expect(await listed(f, "", "/")).toEqual(["assets/"]);
    expect(written(await f.viewer.head(BUCKET, k(`${F}a.zip`))).size).toBe(big.byteLength);
    expect(f.bindings()).toEqual([`folder ${F}`]);
    expect(await f.editor.delete(BUCKET, k(`${F}a/f1`))).toEqual(DONE);
    expect(await f.editor.delete(BUCKET, k(`${F}a.zip`))).toEqual(DONE);
    expect(f.assets()).toHaveLength(0);
  }, 120_000);

  test("two processes that build at once store one table", async () => {
    const f = await mountFixture();
    await f.put(`${F}a.zip`, zipOf("a/x.txt", "a/y.txt"));
    const [a, b] = await Promise.all([rebooted(f), rebooted(f)]);
    expect(await Promise.all([listed(a), listed(b)])).toEqual([[`${F}a.zip`, `${F}a/x.txt`, `${F}a/y.txt`], [`${F}a.zip`, `${F}a/x.txt`, `${F}a/y.txt`]]);
    expect(await listed(await rebooted(f))).toHaveLength(3);
  });
});

test("a bucket's folders are its own", async () => {
  const f = await mountFixture();
  await f.put(`${F}a.txt`, "x");
  await f.compat.insertBucket({ name: "other" as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  expect(await f.compat.findBindings("other" as BucketName, [F as FolderKey])).toEqual([]);
});
