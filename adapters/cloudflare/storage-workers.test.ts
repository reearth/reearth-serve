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

let unhandled = [];
addEventListener("unhandledrejection", (event) => unhandled.push(String(event.reason)));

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
    const { size, chunk, source, end, store, locked, options } = JSON.parse(request.headers.get("x-case"));
    const bytes = new Uint8Array(await request.arrayBuffer());
    let given = 0, taken = 0, ahead = 0, pieces = 0, cancelled = false;
    const body = source === "native" ? new Response(bytes).body : new ReadableStream({
      type: source,
      pull(controller) {
        if (given >= bytes.length) {
          if (end === "wait") return new Promise(() => {});
          if (end === "fail") return controller.error(new Error("the client went away"));
          controller.close();
          controller.byobRequest?.respond(0);
          return;
        }
        const next = bytes.slice(given, given + chunk);
        given += next.length;
        controller.enqueue(next);
      },
      cancel() { cancelled = true; },
    });
    if (locked) body.getReader();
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
    const counting = async (key, stream) => {
      const reader = stream.getReader({ mode: "byob" });
      while (!(await reader.read(new Uint8Array(1024 * 1024))).done) pieces++;
    };
    const refusing = async () => { await scheduler.wait(5); throw new Error("the store refuses"); };
    const cancelling = async (key, stream) => { await scheduler.wait(5); await stream.cancel(); throw new Error("the store refuses"); };
    const put = { slowly, counting, refusing, cancelling }[store];
    unhandled = [];
    const answer = await new R2FileStorage(put ? { put } : BUCKET).put("k", body, "text/plain", size, options)
      .then(({ sha256 }) => ({ sha256, ahead, pieces }), (e) => ({ error: e.message, taken }));
    await scheduler.wait(5);
    return Response.json({ ...answer, cancelled, locked: body.locked, unhandled });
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

type Case = {
  size?: number; chunk?: number; source?: "native" | "bytes"; end?: "fail" | "wait"; locked?: boolean;
  store?: "slowly" | "counting" | "refusing" | "cancelling"; options?: { contentEncoding?: string; originalSize?: number };
};
type Answer = { sha256?: string; error?: string; ahead?: number; taken?: number; pieces?: number; cancelled: boolean; locked: boolean; unhandled: string[] };

async function put(bytes: Uint8Array, over: Case = {}) {
  const bucket = await worker.getR2Bucket("BUCKET");
  await bucket.delete("k");
  const headers = { "x-case": JSON.stringify({ size: bytes.length, chunk: 4099, ...over }) };
  const answer = await (await worker.dispatchFetch("http://storage/", { method: "POST", headers, body: bytes })).json() as Answer;
  const object = await bucket.get("k");
  return { ...answer, object, stored: object && sha256(new Uint8Array(await object.arrayBuffer())) };
}

test.each([0, 1, PIECE - 1, PIECE, PIECE + 1, 2 * PIECE, 3 * PIECE + 17])("the hash of %i bytes is that of the stored object", async (size) => {
  const bytes = randomBytes(size);
  for (const over of [{}, { chunk: 1024 * KIB }, { store: "slowly" }, { source: "native" }, { source: "bytes" }] satisfies Case[]) {
    expect(await put(bytes, over)).toMatchObject({ sha256: sha256(bytes), stored: sha256(bytes) });
  }
});

test("the encoding is stored with the object, and the original size when there is one", async () => {
  const sized = await put(randomBytes(5), { options: { contentEncoding: "gzip", originalSize: 5000 } });
  expect(sized.object).toMatchObject({ httpMetadata: { contentType: "text/plain", contentEncoding: "gzip" }, customMetadata: { "original-size": "5000" } });
  const plain = await put(randomBytes(5));
  expect(plain.object?.httpMetadata).toEqual({ contentType: "text/plain" });
  expect(plain.object?.customMetadata).toEqual({});
});

test.each([undefined, "bytes"] as const)("the store gets a body in large pieces, source %s", async (source) => {
  expect(await put(randomBytes(4 * PIECE), { source, store: "counting" })).toMatchObject({ pieces: 4 });
});

test.each([1, 5000, PIECE, 2 * PIECE, 3 * PIECE + 17])("a body longer or shorter than the declared %i bytes stores nothing", async (size) => {
  for (const actual of [size - 1, size + 1, size + 5000]) for (const over of [{ chunk: 4099 }, { chunk: size }, { source: "native" }] satisfies Case[]) {
    expect(await put(randomBytes(actual), { size, ...over })).toMatchObject({ error: expect.stringMatching(REFUSED), stored: null, unhandled: [] });
  }
  const { error, taken } = await put(randomBytes(size + 1), { size, chunk: size, store: "slowly" });
  expect(error).toMatch(REFUSED);
  expect(taken, "the store never has all the declared bytes of a longer body").toBeLessThan(size);
});

test.each([5000, PIECE + 5000])("a body that fails after %i bytes rejects with its own error and stores nothing", async (sent) => {
  for (const size of [sent, 2 * PIECE]) {
    expect(await put(randomBytes(sent), { size, end: "fail" })).toMatchObject({ error: "the client went away", stored: null, unhandled: [] });
  }
});

test.each(["refusing", "cancelling"] as const)("a store %s a body that waits for its next bytes lets go of it", async (store) => {
  for (const sent of [5000, PIECE + 5000]) {
    expect(await put(randomBytes(sent), { size: 2 * PIECE, end: "wait", store })).toMatchObject({ error: "the store refuses", cancelled: true, locked: false, unhandled: [] });
  }
});

test("a locked body is refused", async () => {
  expect(await put(randomBytes(5), { locked: true })).toMatchObject({ error: expect.stringMatching(/locked/), stored: null, unhandled: [] });
});

test("a slow store holds the body back", async () => {
  const bytes = randomBytes(2048 * KIB);
  const { ahead, stored } = await put(bytes, { store: "slowly" });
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

  test.each([["ten", 10, 10], ["ten", 11, 10], ["empty", 0, 0], ["empty", 1, 0]])("of %s that starts at %i has no bytes and the full size", async (key, offset, size) => {
    expect(await read(key, offset, 5)).toMatchObject({ body: "", size, range: { offset: size, length: 0, totalSize: size } });
  });

  test("whose key is missing is null", async () => {
    expect(await read("missing", 0, 5)).toBeNull();
  });
});
