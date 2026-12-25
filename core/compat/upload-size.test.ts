// What one unfinished upload may hold: no more than its completion can store.
import { describe, expect, test } from "vitest";
import { compatFixture } from "../../adapters/memory/gcs-fixture";
import { storeCredentials } from "../../adapters/memory/service-fixture";
import type { Limits } from "../types";
import { createHasher } from "./hash";
import { objectLayer } from "./layer";
import type { BucketName, CredentialId, ObjectKey } from "./model";
import { multipartUploads, type PartBody } from "./multipart";
import { resumableUploads } from "./upload";
import { hashesOnceRead } from "./verified";

const BUCKET = "media";
const KEY = "big.bin" as ObjectKey;
const TOO_LARGE = { ok: false, error: { code: "too_large" } };
const META = { contentType: "text/plain", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null };
const NO_HASH = { crc32c: null, md5: null };

async function setup(limits: Omit<Limits, "subrequestBudget">) {
  const f = await compatFixture({ limits: { subrequestBudget: 700, ...limits } });
  await storeCredentials(f.compat, ["SERVEA"]);
  const service = {
    kind: "service" as const, id: "SERVEA" as CredentialId, grant: { projectId: "p1", bucket: BUCKET as BucketName, role: "editor" as const }, revokedAt: null,
  };
  const layer = objectLayer(f.deps, service);
  const staged = async () => {
    const { keys } = await f.storage.list("compat-staging/");
    return (await Promise.all(keys.map(async (key) => (await f.storage.head(key))!.size))).reduce((sum, size) => sum + size, 0);
  };
  return { ...f, layer, staged, gcs: resumableUploads(f.deps, service, layer), s3: multipartUploads(f.deps, service, layer) };
}

/** Counts what is read of it. */
function counted(text: string) {
  const read = { bytes: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      read.bytes += text.length;
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  }, { highWaterMark: 0 });
  return { read, stream };
}

describe("a resumable upload", () => {
  async function begun(limits: Omit<Limits, "subrequestBudget">) {
    const s = await setup(limits);
    const id = await s.gcs.begin(BUCKET, KEY, META);
    if (!id.ok) throw new Error(id.error.code);
    const send = (start: number, text: string, total: number | null) => {
      const body = counted(text);
      return s.gcs.append(id.value, BUCKET, { start, size: text.length, total }, body.stream, NO_HASH).then((result) => ({ result, read: body.read.bytes }));
    };
    return { ...s, send };
  }

  test("takes what one write can store, and refuses the chunk that goes past it before reading it", async () => {
    const s = await begun({ storedBytesPerRequest: 6 });
    expect((await s.send(0, "aaaa", null)).result).toEqual({ ok: true, value: { kind: "incomplete", received: 4 } });
    expect(await s.send(4, "bbb", null)).toEqual({ result: TOO_LARGE, read: 0 });
    expect(await s.staged()).toBe(4);
    expect((await s.send(4, "bb", 6)).result).toMatchObject({ ok: true, value: { kind: "committed", info: { size: 6 } } });
  });

  test("refuses the first chunk that declares a larger total", async () => {
    const s = await begun({ storedBytesPerRequest: 6 });
    expect(await s.send(0, "aaaa", 7)).toEqual({ result: TOO_LARGE, read: 0 });
    expect(await s.staged()).toBe(0);
  });

  test("takes no chunk one request cannot hash, and may be larger than that in all", async () => {
    const s = await begun({ storedBytesPerRequest: 6, hashedBytesPerRequest: 3 });
    expect(await s.send(0, "aaaa", null)).toEqual({ result: TOO_LARGE, read: 0 });
    expect((await s.send(0, "aaa", null)).result.ok).toBe(true);
    expect((await s.send(3, "bbb", 6)).result).toMatchObject({ ok: true, value: { kind: "committed", info: { size: 6 } } });
  });

  test("holds at most 5 TiB where the runtime has no limit", async () => {
    const s = await begun({});
    expect((await s.send(0, "aaaa", 5 * 1024 ** 4 + 1)).result).toEqual(TOO_LARGE);
    expect((await s.send(0, "aaaa", 5 * 1024 ** 4)).result.ok).toBe(true);
  });
});

describe("an S3 multipart upload", () => {
  async function created(limits: Omit<Limits, "subrequestBudget">) {
    const s = await setup(limits);
    const id = await s.s3.create(BUCKET, KEY, META);
    if (!id.ok) throw new Error(id.error.code);
    const target = { bucket: BUCKET, key: KEY, uploadId: id.value };
    const send = async (number: number, text: string) => {
      const { stream, read } = counted(text);
      const hasher = createHasher();
      hasher.update(new TextEncoder().encode(text));
      const body: PartBody = { stream, size: text.length, hashes: hashesOnceRead(hasher), checksum: () => null };
      const result = await s.s3.putPart(target, number, body);
      return { result: result.ok ? { ok: true, size: result.value.size } : result, read: read.bytes };
    };
    return { ...s, target, send };
  }

  test("refuses the part that takes it past what a Complete can hash before reading it, and counts a part sent again once", async () => {
    const s = await created({ hashedBytesPerRequest: 6 });
    expect((await s.send(1, "aaaa")).result).toEqual({ ok: true, size: 4 });
    expect(await s.send(2, "bbb")).toEqual({ result: TOO_LARGE, read: 0 });
    expect(await s.send(1, "ccccccc")).toEqual({ result: TOO_LARGE, read: 0 });
    expect(await s.staged()).toBe(4);
    expect((await s.send(1, "cccccc")).result).toEqual({ ok: true, size: 6 });
    expect(await s.staged()).toBe(6);
  });

  test("of parts sent at once only those that fit stay", async () => {
    const s = await created({ hashedBytesPerRequest: 6 });
    const sent = await Promise.all([1, 2, 3, 4].map((n) => s.send(n, "aaa")));
    expect(sent.filter(({ result }) => result.ok)).toHaveLength(2);
    expect(sent.filter(({ result }) => !result.ok).map(({ result }) => result)).toEqual([TOO_LARGE, TOO_LARGE]);
    expect(await s.staged()).toBe(6);
  });

  test("counts a copied part like one that was sent", async () => {
    const s = await created({ hashedBytesPerRequest: 6 });
    const source = "source" as ObjectKey;
    expect((await s.layer.put(BUCKET, source, META, { stream: counted("ssss").stream, size: 4 })).ok).toBe(true);
    await s.send(1, "aaa");
    const copy = (range: { first: number; last: number } | null) => s.s3.copyPart(s.target, 2, { bucket: BUCKET, key: source }, () => null, range);
    expect(await copy(null)).toEqual(TOO_LARGE);
    expect(await s.staged()).toBe(3);
    expect(await copy({ first: 0, last: 2 })).toMatchObject({ ok: true, value: { size: 3 } });
  });
});
