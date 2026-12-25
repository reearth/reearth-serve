import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { compatFixture } from "../../adapters/memory/gcs-fixture";
import { storeCredentials } from "../../adapters/memory/service-fixture";
import type { ServicePrincipal } from "../auth/types";
import type { Limits } from "../types";
import { checksumOf, type Checksum } from "./checksum";
import { copyObject, type CopyRequest } from "./copy";
import { hashesOnceRead } from "./verified";
import { createHasher } from "./hash";
import { objectLayer } from "./layer";
import type { CredentialId, ObjectAccess, ObjectKey, PutMeta } from "./model";
import { compositeOf, multipartUploads, type Completion, type PartBody } from "./multipart";
import { resumableUploads, sweepUploads, UPLOAD_TTL_MS } from "./upload";

const BUCKET = "media";
const key = (k: string) => k as ObjectKey;
const bytes = (s: string) => new TextEncoder().encode(s);
const md5 = (s: string) => createHash("md5").update(s).digest("hex");
const meta = (m: Partial<PutMeta> = {}): PutMeta =>
  ({ contentType: "text/plain", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null, ...m });

function partBody(text: string, checksum: Checksum | null = null): PartBody {
  const hasher = createHasher();
  hasher.update(bytes(text));
  return { stream: new Blob([text]).stream(), size: text.length, hashes: hashesOnceRead(hasher), checksum: () => checksum };
}

async function setup(over: Parameters<typeof compatFixture>[0] = {}) {
  const f = await compatFixture(over);
  await storeCredentials(f.compat, ["SERVEA", "SERVEB"]);
  let clock = 1_000_000;
  const now = () => clock;
  const as = (id = "SERVEA", over: Partial<ServicePrincipal["grant"]> = {}) => {
    const service: ServicePrincipal = {
      kind: "service", id: id as CredentialId, grant: { projectId: "p1", bucket: BUCKET, role: "editor", ...over }, revokedAt: null,
    };
    const layer = objectLayer(f.deps, service, now);
    return { layer, multi: multipartUploads(f.deps, service, layer, now), gcs: resumableUploads(f.deps, service, layer, now) };
  };
  const { layer, multi, gcs } = as();
  async function write(k: string, text: string, m: Partial<PutMeta> = {}) {
    const put = await layer.put(BUCKET, key(k), meta(m), { stream: new Blob([text]).stream(), size: text.length });
    if (!put.ok) throw new Error(put.error.code);
    return put.value;
  }
  async function read(k: string): Promise<string | null> {
    const opened = await layer.open(BUCKET, key(k));
    const located = opened.ok ? await opened.value.locate({ range: null, ifRange: undefined }) : null;
    return located && "file" in located ? new Response(located.file.body as ReadableStream).text() : null;
  }
  async function begin(k = "big.bin", m: Partial<PutMeta> = {}) {
    const made = await multi.create(BUCKET, key(k), meta(m));
    if (!made.ok) throw new Error(made.error.code);
    return { bucket: BUCKET, key: key(k), uploadId: made.value as string };
  }
  const isPublic = async (k: string) => {
    const grant = await layer.grant(BUCKET, key(k));
    return grant.ok && grant.value.public;
  };
  const staged = async () => (await f.storage.list("compat-staging/")).keys;
  return { ...f, as, layer, multi, gcs, write, read, begin, isPublic, staged, now, advance: (ms: number) => { clock += ms; } };
}

const completion = (texts: Record<number, string>, over: Partial<Completion> = {}): Completion => ({
  parts: Object.entries(texts).map(([n, text]) => ({ partNumber: Number(n), md5: md5(text), checksum: null })),
  size: null, checksum: null, condition: async () => ({ ok: true, value: null }), ...over,
});

describe("multipart uploads", () => {
  test("parts sent in any order and sent again become one object in part order, and a repeated complete answers it again", async () => {
    const s = await setup();
    const up = await s.begin("big.bin", { contentType: "a/b", userMeta: { k: "v" } });
    for (const [n, text] of [[7, "ccc"], [1, "old"], [3, "bbb"], [1, "aaa"]] as const) {
      expect((await s.multi.putPart(up, n, partBody(text))).ok).toBe(true);
    }
    expect(await s.staged()).toHaveLength(3);
    const done = await s.multi.complete(up, completion({ 1: "aaa", 3: "bbb", 7: "ccc" }));
    if (!done.ok) throw new Error(done.error.code);
    expect(await s.read("big.bin")).toBe("aaabbbccc");
    expect(done.value).toMatchObject({ size: 9, contentType: "a/b", userMeta: { k: "v" } });
    expect(Buffer.from(done.value.hashes!.md5).toString("hex")).toBe(md5("aaabbbccc"));
    expect(await s.layer.head(BUCKET, key("big.bin"))).toEqual(done);
    expect(await s.multi.complete(up, completion({ 1: "aaa" }))).toEqual(done);
    expect(await s.staged()).toEqual([]);
  });

  test("parts sent in parallel are all kept", async () => {
    const s = await setup();
    const up = await s.begin();
    const texts = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, `part-${i + 1};`]));
    await Promise.all(Object.entries(texts).reverse().map(([n, text]) => s.multi.putPart(up, Number(n), partBody(text))));
    expect((await s.multi.complete(up, completion(texts))).ok).toBe(true);
    expect(await s.read("big.bin")).toBe(Object.values(texts).join(""));
  });

  test("a part left out of the complete is dropped", async () => {
    const s = await setup();
    const up = await s.begin();
    await s.multi.putPart(up, 1, partBody("a"));
    await s.multi.putPart(up, 2, partBody("b"));
    expect((await s.multi.complete(up, completion({ 2: "b" }))).ok).toBe(true);
    expect(await s.read("big.bin")).toBe("b");
    expect(await s.staged()).toEqual([]);
  });

  test("a wrong part tag, an unknown part or a wrong size leaves the upload open", async () => {
    const s = await setup();
    const up = await s.begin();
    await s.multi.putPart(up, 1, partBody("a"));
    expect(await s.multi.complete(up, completion({ 1: "x" }))).toEqual({ ok: false, error: { code: "invalid_part" } });
    expect(await s.multi.complete(up, completion({ 1: "a", 2: "b" }))).toEqual({ ok: false, error: { code: "invalid_part" } });
    expect(await s.multi.complete(up, completion({ 1: "a" }, { size: 2 }))).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(await s.read("big.bin")).toBeNull();
    expect((await s.multi.complete(up, completion({ 1: "a" }, { size: 1 }))).ok).toBe(true);
  });

  test("more bytes than one request may hash are refused before the upload is sealed, and a copy or a part of them before it is read", async () => {
    const limits: Limits = { subrequestBudget: 700 };
    const s = await setup({ limits });
    await s.write("large", "123456");
    limits.hashedBytesPerRequest = 5;
    const target = await s.begin();
    limits.hashedBytesPerRequest = undefined;
    const one = await s.multi.putPart(target, 1, partBody("aaaa"));
    const two = await s.multi.putPart(target, 2, partBody("bb"));
    limits.hashedBytesPerRequest = 5;
    if (!one.ok || !two.ok) throw new Error("not stored");
    const listed = [{ partNumber: 1, md5: md5("aaaa"), checksum: null }, { partNumber: 2, md5: md5("bb"), checksum: null }];
    const complete = (parts: typeof listed) => s.multi.complete(target, { parts, size: null, checksum: null, condition: async () => ({ ok: true, value: null }) });
    expect(await complete(listed)).toEqual({ ok: false, error: { code: "too_large" } });
    expect(await complete(listed.slice(0, 1))).toMatchObject({ ok: true, value: { size: 4 } });

    const source = { bucket: BUCKET, key: key("large") };
    const admits = () => null;
    expect(await copyObject(s.layer, { source, target: { bucket: BUCKET, key: key("copy") }, admits, replace: null, access: null, ifGenerationMatch: null }))
      .toEqual({ ok: false, error: { code: "too_large" } });
    const next = await s.begin("next.bin");
    expect(await s.multi.copyPart(next, 1, source, admits, null)).toEqual({ ok: false, error: { code: "too_large" } });
    expect(await s.multi.copyPart(next, 1, source, admits, { first: 0, last: 3 })).toMatchObject({ ok: true, value: { size: 4 } });
  });

  test("a checksum of the whole object that is wrong publishes nothing and ends the upload", async () => {
    const s = await setup();
    const wrong = { checksum: { kind: "object", checksum: checksumOf("crc32", bytes("other")) } } as const;
    const up = await s.begin();
    await s.multi.putPart(up, 1, partBody("ab"));
    await s.multi.putPart(up, 2, partBody("cd"));
    expect(await s.multi.complete(up, completion({ 1: "ab", 2: "cd" }, wrong))).toEqual({ ok: false, error: { code: "bad_digest" } });
    expect(await s.read("big.bin")).toBeNull();
    expect(await s.staged()).toEqual([]);
    expect((await s.multi.putPart(up, 3, partBody("e"))).ok).toBe(false);

    const again = await s.begin();
    await s.multi.putPart(again, 1, partBody("ab"));
    await s.multi.putPart(again, 2, partBody("cd"));
    const right = { checksum: { kind: "object", checksum: checksumOf("crc32", bytes("abcd")) } } as const;
    expect((await s.multi.complete(again, completion({ 1: "ab", 2: "cd" }, right))).ok).toBe(true);
  });

  test("a composite checksum is checked against the parts' own", async () => {
    const s = await setup();
    const up = await s.begin();
    const sums = ["ab", "cd"].map((t) => checksumOf("sha256", bytes(t)));
    await s.multi.putPart(up, 1, partBody("ab", sums[0]));
    await s.multi.putPart(up, 2, partBody("cd", sums[1]));
    const of = (value: string, parts = 2): Partial<Completion> =>
      ({ checksum: { kind: "composite", checksum: { algorithm: "sha256", value }, parts } });
    const texts = { 1: "ab", 2: "cd" };
    expect(await s.multi.complete(up, completion(texts, of(sums[0].value)))).toEqual({ ok: false, error: { code: "bad_digest" } });
    expect(await s.multi.complete(up, completion(texts, of(compositeOf(sums)!, 3)))).toEqual({ ok: false, error: { code: "bad_digest" } });
    expect((await s.multi.complete(up, completion(texts, of(compositeOf(sums)!)))).ok).toBe(true);
  });

  test("only the credential that began an upload can use it, and a GCS session is no S3 upload or the reverse", async () => {
    const s = await setup();
    const up = await s.begin();
    const other = s.as("SERVEB").multi;
    const gone = { ok: false, error: { code: "no_such_upload" } };
    expect(await other.putPart(up, 1, partBody("a"))).toEqual(gone);
    expect(await other.listParts(up, 0, 10)).toEqual(gone);
    expect(await other.complete(up, completion({ 1: "a" }))).toEqual(gone);
    expect(await other.abort(up)).toEqual(gone);
    expect(await s.multi.putPart({ ...up, key: key("else") }, 1, partBody("a"))).toEqual(gone);
    expect(await s.gcs.status(up.uploadId, BUCKET)).toEqual(gone);
    expect(await s.gcs.cancel(up.uploadId, BUCKET)).toEqual(gone);
    const begun = await s.gcs.begin(BUCKET, key("big.bin"), meta());
    if (!begun.ok) throw new Error("begin");
    expect(await s.multi.putPart({ ...up, uploadId: begun.value }, 1, partBody("a"))).toEqual(gone);
    expect(await s.multi.abort({ ...up, uploadId: begun.value })).toEqual(gone);
  });

  test("abort drops the parts, and nothing can be added or completed after it", async () => {
    const s = await setup();
    const up = await s.begin();
    await s.multi.putPart(up, 1, partBody("a"));
    expect((await s.multi.abort(up)).ok).toBe(true);
    expect(await s.staged()).toEqual([]);
    for (const late of [s.multi.putPart(up, 2, partBody("b")), s.multi.complete(up, completion({ 1: "a" })), s.multi.abort(up)]) {
      expect(await late).toEqual({ ok: false, error: { code: "no_such_upload" } });
    }
    expect(await s.staged()).toEqual([]);
  });

  test("an expired upload takes no more requests, and the sweep queues its bytes", async () => {
    const s = await setup();
    const queued: string[] = [];
    s.deps.pendingCleanup = { add: async (p) => { queued.push(p); }, list: async () => [], remove: async () => {} };
    const up = await s.begin();
    await s.multi.putPart(up, 1, partBody("a"));
    s.advance(UPLOAD_TTL_MS + 1);
    expect(await s.multi.putPart(up, 2, partBody("b"))).toEqual({ ok: false, error: { code: "no_such_upload" } });
    expect(await s.multi.complete(up, completion({ 1: "a" }))).toEqual({ ok: false, error: { code: "no_such_upload" } });
    expect((await sweepUploads(s.deps, s.now())).sessions).toBe(1);
    expect(queued).toEqual([`compat-staging/${up.uploadId}/`]);
  });

  test("a complete that failed in storage can be repeated, and is held to what the first one asked", async () => {
    const s = await setup();
    const up = await s.begin();
    await s.multi.putPart(up, 1, partBody("a"));
    const { get } = s.storage;
    s.storage.get = async () => { throw new Error("storage is down"); };
    const wrong = { checksum: { kind: "object", checksum: checksumOf("crc32", bytes("b")) } } as const;
    await expect(s.multi.complete(up, completion({ 1: "a" }, wrong))).rejects.toThrow("down");
    s.storage.get = get;
    expect(await s.multi.complete(up, completion({ 1: "a" }))).toEqual({ ok: false, error: { code: "bad_digest" } });
    expect(await s.read("big.bin")).toBeNull();
  });

  test("a complete on a condition that no longer holds changes nothing", async () => {
    const s = await setup();
    await s.write("big.bin", "live");
    const up = await s.begin();
    await s.multi.putPart(up, 1, partBody("a"));
    expect(await s.multi.complete(up, completion({ 1: "a" }, { condition: async () => ({ ok: true, value: 0 }) })))
      .toEqual({ ok: false, error: { code: "precondition_failed" } });
    expect(await s.read("big.bin")).toBe("live");
  });

  test("a viewer can neither begin an upload nor add to one", async () => {
    const s = await setup();
    const up = await s.begin();
    const viewer = s.as("SERVEA", { role: "viewer" }).multi;
    const forbidden = { ok: false, error: { code: "forbidden" } };
    expect(await viewer.create(BUCKET, key("x"), meta())).toEqual(forbidden);
    expect(await viewer.putPart(up, 1, partBody("a"))).toEqual(forbidden);
  });

  test("a part copied from an object that is not public keeps the finished object restricted in a public bucket", async () => {
    const s = await setup();
    await s.compat.updateBucket("p1", BUCKET as never, { defaultObjectAccess: "public" });
    await s.write("secret.txt", "0123456789", { access: "restricted" });
    await s.write("open.txt", "abcdef", { access: "public" });
    for (const [source, target, visible] of [["secret.txt", "a.bin", false], ["open.txt", "b.bin", true]] as const) {
      const up = await s.begin(target);
      const copied = await s.multi.copyPart(up, 1, { bucket: BUCKET, key: key(source) }, () => null, { first: 2, last: 4 });
      if (!copied.ok) throw new Error(copied.error.code);
      const md5s = [{ partNumber: 1, md5: Buffer.from(copied.value.md5).toString("hex"), checksum: null }];
      expect((await s.multi.complete(up, completion({}, { parts: md5s }))).ok).toBe(true);
      expect(await s.isPublic(target)).toBe(visible);
    }
    expect(await s.read("a.bin")).toBe("234");
    const up = await s.begin("c.bin");
    expect(await s.multi.copyPart(up, 1, { bucket: BUCKET, key: key("open.txt") }, () => null, { first: 2, last: 6 }))
      .toMatchObject({ ok: false, error: { code: "invalid" } });
  });
});

describe("copyObject", () => {
  const request = (from: string, to: string, over: Partial<CopyRequest> = {}): CopyRequest => ({
    source: { bucket: BUCKET, key: key(from) }, target: { bucket: BUCKET, key: key(to) },
    admits: () => null, replace: null, access: null, ifGenerationMatch: null, ...over,
  });

  test("copies bytes and metadata, or takes the metadata it is given", async () => {
    const s = await setup();
    const source = await s.write("a", "hello", { contentType: "a/b", userMeta: { k: "v" } });
    const copied = await copyObject(s.layer, request("a", "b"));
    expect(copied).toMatchObject({ ok: true, value: { source, copy: { key: "b", contentType: "a/b", userMeta: { k: "v" }, hashes: source.hashes } } });
    expect(await s.read("b")).toBe("hello");
    const replace = { contentType: "c/d", contentEncoding: null, userMeta: { n: "1" } };
    expect(await copyObject(s.layer, request("a", "c", { replace }))).toMatchObject({ ok: true, value: { copy: { contentType: "c/d", userMeta: { n: "1" } } } });
  });

  test.each<[ObjectAccess, ObjectAccess, ObjectAccess | null, boolean]>([
    ["public", "restricted", null, false],
    ["public", "restricted", "public", true],
    ["public", "public", null, true],
    ["public", "public", "restricted", false],
    ["restricted", "public", null, false],
    ["restricted", "restricted", null, false],
  ])("in a %s bucket, a copy of a %s object naming %s is public: %s", async (byDefault, source, access, visible) => {
    const s = await setup();
    await s.write("a", "hello", { access: source });
    await s.compat.updateBucket("p1", BUCKET as never, { defaultObjectAccess: byDefault });
    expect((await copyObject(s.layer, request("a", "b", { access }))).ok).toBe(true);
    expect(await s.isPublic("b")).toBe(visible);
  });

  test("a restricted object is not copied over a public one unless the request says so", async () => {
    const s = await setup();
    await s.write("a", "secret");
    await s.write("b", "open", { access: "public" });
    expect(await copyObject(s.layer, request("a", "b"))).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(await s.read("b")).toBe("open");
    expect((await copyObject(s.layer, request("a", "b", { access: "public" }))).ok).toBe(true);
  });

  test("onto itself keeps the bytes and the access, and changes the metadata", async () => {
    const s = await setup();
    for (const access of ["public", "restricted"] as const) {
      const before = await s.write(access, "hello", { access });
      const replace = { contentType: "c/d", contentEncoding: null, userMeta: {} };
      const copied = await copyObject(s.layer, request(access, access, { replace }));
      if (!copied.ok) throw new Error(copied.error.code);
      expect(copied.value.copy.generation).toBeGreaterThan(before.generation);
      expect(copied.value.copy.contentType).toBe("c/d");
      expect(await s.read(access)).toBe("hello");
      expect(await s.isPublic(access)).toBe(access === "public");
    }
    expect(await copyObject(s.layer, request("public", "public", { ifGenerationMatch: 1 })))
      .toEqual({ ok: false, error: { code: "precondition_failed" } });
  });

  test("onto itself while another write lands is a conflict, and the other write stays", async () => {
    const s = await setup();
    await s.write("a", "first");
    const { get } = s.storage;
    s.storage.get = async (...args) => {
      s.storage.get = get;
      const file = await s.storage.get(...args);
      await s.write("a", "second");
      return file;
    };
    expect(await copyObject(s.layer, request("a", "a"))).toEqual({ ok: false, error: { code: "busy" } });
    expect(await s.read("a")).toBe("second");
  });

  test("the source's conditions and the target's generation are held to", async () => {
    const s = await setup();
    await s.write("a", "hello");
    await s.write("b", "live");
    expect(await copyObject(s.layer, request("a", "b", { admits: () => ({ code: "precondition_failed" }) })))
      .toEqual({ ok: false, error: { code: "precondition_failed" } });
    expect(await copyObject(s.layer, request("a", "b", { ifGenerationMatch: 0 }))).toEqual({ ok: false, error: { code: "precondition_failed" } });
    expect(await copyObject(s.layer, request("gone", "b"))).toEqual({ ok: false, error: { code: "no_such_key" } });
    expect(await s.read("b")).toBe("live");
  });

  test("another bucket answers the same whether or not it exists", async () => {
    const s = await setup();
    await s.write("a", "hello");
    for (const bucket of ["other", "nowhere"]) {
      const absent = { ok: false, error: { code: "no_such_bucket" } };
      expect(await copyObject(s.layer, request("a", "b", { source: { bucket, key: key("a") } }))).toEqual(absent);
      expect(await copyObject(s.layer, request("a", "b", { target: { bucket, key: key("a") } }))).toEqual(absent);
    }
  });
});
