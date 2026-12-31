/**
 * `R2FileStorage` in the Workers runtime: Node has no `DigestStream`, no
 * `FixedLengthStream` and no `readAtLeast`, and R2's errors are the binding's.
 */
import { createHash, randomBytes } from "node:crypto";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const WORKER = `
import { R2FileStorage } from "./storage";

export default {
  async fetch(request, { BUCKET }) {
    if (request.method === "GET") {
      const { key, range } = JSON.parse(request.headers.get("x-case"));
      try {
        const file = await new R2FileStorage(BUCKET).get(key, range);
        return Response.json(file && { ...file, body: await new Response(file.body).text() });
      } catch (e) {
        return Response.json({ error: e.message });
      }
    }
    const { size, chunk, fail, slow } = JSON.parse(request.headers.get("x-case"));
    const bytes = new Uint8Array(await request.arrayBuffer());
    let given = 0, taken = 0, ahead = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (given >= bytes.length) return fail ? controller.error(new Error("the client went away")) : controller.close();
        const next = bytes.slice(given, given + chunk);
        given += next.length;
        controller.enqueue(next);
      },
    });
    const slowly = async (key, stream, options) => {
      const taking = new TransformStream({
        async transform(piece, controller) {
          await scheduler.wait(1);
          taken += piece.length;
          ahead = Math.max(ahead, given - taken);
          controller.enqueue(piece);
        },
      });
      const { readable, writable } = new FixedLengthStream(size);
      stream.pipeThrough(taking).pipeTo(writable).catch(() => {});
      return BUCKET.put(key, readable, options);
    };
    try {
      const put = await new R2FileStorage(slow ? { put: slowly } : BUCKET).put("k", body, "text/plain", size, { originalSize: 5000 });
      return Response.json({ sha256: put.sha256, ahead });
    } catch (e) {
      return Response.json({ error: e.message, taken });
    }
  },
};`;

const KIB = 1024;
const PIECE = 256 * KIB;
/** What the upload routes answer with 400. */
const REFUSED = /declared Content-Length|FixedLengthStream/;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
let worker: Miniflare;

beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: { contents: WORKER, resolveDir: import.meta.dirname, loader: "js" },
    bundle: true, write: false, format: "esm", target: "es2022",
  });
  worker = new Miniflare(convertV4MiniflareOptions({
    name: "storage", modules: true, script: outputFiles[0].text, r2Buckets: ["BUCKET"],
    compatibilityDate: "2025-03-10", compatibilityFlags: ["nodejs_compat"],
  }));
  await worker.ready;
}, 30_000);

afterAll(() => worker?.dispose());

async function put(bytes: Uint8Array, over: { size?: number; chunk?: number; fail?: boolean; slow?: boolean } = {}) {
  const bucket = await worker.getR2Bucket("BUCKET");
  await bucket.delete("k");
  const headers = { "x-case": JSON.stringify({ size: bytes.length, chunk: 4099, ...over }) };
  const answer = await (await worker.dispatchFetch("http://storage/", { method: "POST", headers, body: bytes })).json() as { sha256?: string; error?: string; ahead?: number; taken?: number };
  const object = await bucket.get("k");
  return { ...answer, originalSize: object?.customMetadata?.["original-size"], stored: object && sha256(new Uint8Array(await object.arrayBuffer())) };
}

test.each([0, 1, PIECE - 1, PIECE, PIECE + 1, 2 * PIECE, 3 * PIECE + 17])("the hash of %i bytes is that of the stored object", async (size) => {
  const bytes = randomBytes(size);
  for (const over of [{}, { chunk: 1024 * KIB }, { slow: true }]) {
    expect(await put(bytes, over)).toMatchObject({ sha256: sha256(bytes), stored: sha256(bytes), originalSize: "5000" });
  }
});

test.each([1, 5000, PIECE, 2 * PIECE, 3 * PIECE + 17])("a body longer or shorter than the declared %i bytes stores nothing", async (size) => {
  for (const actual of [size - 1, size + 1, size + 5000]) for (const chunk of [4099, size]) {
    expect(await put(randomBytes(actual), { size, chunk })).toMatchObject({ error: expect.stringMatching(REFUSED), stored: null });
  }
  const { error, taken } = await put(randomBytes(size + 1), { size, chunk: size, slow: true });
  expect(error).toMatch(REFUSED);
  expect(taken, "the store never has all the declared bytes of a longer body").toBeLessThan(size);
});

test("a body that fails rejects with its own error and stores nothing", async () => {
  expect(await put(randomBytes(PIECE + 5000), { size: 2 * PIECE, fail: true })).toMatchObject({ error: "the client went away", stored: null });
});

test("a slow store holds the body back", async () => {
  const bytes = randomBytes(2048 * KIB);
  const { ahead, stored } = await put(bytes, { slow: true });
  expect(stored).toBe(sha256(bytes));
  expect(ahead).toBeLessThan(3 * PIECE);
});

describe("a range of an object", () => {
  const read = async (key: string, offset: number, length: number) =>
    (await worker.dispatchFetch("http://storage/", { headers: { "x-case": JSON.stringify({ key, range: { offset, length } }) } })).json();

  beforeAll(async () => {
    const bucket = await worker.getR2Bucket("BUCKET");
    await bucket.put("ten", "0123456789", { httpMetadata: { contentType: "text/plain" }, customMetadata: { "original-size": "5000" } });
    await bucket.put("empty", "");
  });

  test.each([
    { name: "inside it", offset: 3, length: 4, body: "3456" },
    { name: "that ends past its end", offset: 8, length: 100, body: "89" },
    { name: "that is open ended", offset: 8, length: Number.MAX_SAFE_INTEGER, body: "89" },
    { name: "of no bytes", offset: 4, length: 0, body: "" },
  ])("$name has those bytes and the full size", async ({ offset, length, body }) => {
    expect(await read("ten", offset, length)).toMatchObject({
      body, size: 10, contentType: "text/plain", originalSize: 5000, etag: expect.stringMatching(/^".+"$/), range: { offset, length: body.length, totalSize: 10 },
    });
  });

  test.each([["ten", 10], ["empty", 0]])("that starts past the end of %s has no bytes and the full size", async (key, size) => {
    expect(await read(key, size + 1, 5)).toMatchObject({ body: "", size, range: { offset: size, length: 0, totalSize: size } });
  });

  test("whose key is missing is null", async () => {
    expect(await read("missing", 0, 5)).toBeNull();
  });

  // Miniflare lets this start through its own check and then fails without R2's
  // code. When this test fails, Miniflare answers as R2 does: move the two above.
  test.each([["ten", 10], ["empty", 0]])("that starts at the end of %s is an error of Miniflare's own, which is passed on", async (key, size) => {
    expect(await read(key, size, 5)).toEqual({ error: "get: Unspecified error (0)" });
  });
});
