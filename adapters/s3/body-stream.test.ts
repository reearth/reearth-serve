import type { RequestListener } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";
import { readBytes, readText } from "../contract/bytes";
import type { S3ClientOptions } from "./client";
import { errorXml, fakeStore } from "./fake-store";
import { S3FileStorage } from "./storage";

const MIB = 1024 * 1024;
const IDLE = 40;
/** Too large to sit in socket buffers. */
const large = Uint8Array.from({ length: 12 * MIB }, (_, i) => (i * 31 + (i >> 12)) & 0xff);
/** A failed assertion prints what it got, so not the bytes themselves. */
const countBytes = async (body: ReadableStream) => (await readBytes(body)).byteLength;
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

/** Serves one object, with ranges. `resumed` answers every request after the first instead. */
function object(data: Uint8Array, options: { etag?: string; resumed?: RequestListener } = {}): RequestListener {
  let served = 0;
  return (req, res) => {
    if (served++ > 0 && options.resumed) return options.resumed(req, res);
    if (options.etag !== undefined) res.setHeader("ETag", options.etag);
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (!range) return void res.writeHead(200, { "Content-Length": data.byteLength }).end(data);
    const first = Number(range[1]);
    const last = Math.min(range[2] ? Number(range[2]) : Infinity, data.byteLength - 1);
    res.writeHead(206, {
      "Content-Range": `bytes ${first}-${last}/${data.byteLength}`,
      "Content-Length": last - first + 1,
    });
    res.end(data.subarray(first, last + 1));
  };
}

async function setUp(respond: RequestListener, options: S3ClientOptions = {}) {
  const store = await fakeStore(respond, { idleMs: IDLE, ...options });
  const disconnected = () => vi.waitFor(async () => expect(await store.openConnections()).toBe(0), 3000);
  return { store, storage: new S3FileStorage(store.client), disconnected };
}

describe("a body that is not being read", () => {
  test("gives up its connection, and reads back whole afterwards", async () => {
    const { store, storage, disconnected } = await setUp(object(large, { etag: '"v1"' }));
    const file = await storage.get("a");
    await disconnected();
    expect(store.requests).toHaveLength(1);
    expect(same(await readBytes(file!.body), large)).toBe(true);
    expect(store.requests).toHaveLength(2);
    expect(store.requests[1].headers["if-match"]).toBe('"v1"');
  });

  test("continues at the same byte each time its reader pauses, also inside a range", async () => {
    const { storage, disconnected } = await setUp(object(large, { etag: '"v1"' }));
    const range = { offset: 1001, length: 10 * MIB };
    const reader = (await storage.get("a", range))!.body.getReader();
    const chunks: Uint8Array[] = [];
    for (let i = 0; ; i++) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      if (i === 0 || i === 3) await disconnected();
    }
    expect(same(Buffer.concat(chunks), large.subarray(1001, 1001 + 10 * MIB))).toBe(true);
  });

  test("returns the connection to use when everything has already arrived", async () => {
    const { store, storage } = await setUp(object(new TextEncoder().encode("small"), { etag: '"v1"' }));
    const first = await storage.get("a");
    await sleep(IDLE * 3);
    const second = await storage.get("a");
    expect(await store.openConnections()).toBe(1);
    expect(await readText(second!.body)).toBe("small");
    expect(await readText(first!.body)).toBe("small");
    expect(store.requests).toHaveLength(2);
  });

  test("does not keep the process running", async () => {
    const { storage } = await setUp(object(large, { etag: '"v1"' }), { idleMs: 60_000 });
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const before = timers();
    // Enough of them to stand out from the timers of the test runner.
    const files = await Promise.all(Array.from({ length: 20 }, (_, i) => storage.get(String(i))));
    expect(timers()).toBeLessThan(before + files.length);
    await Promise.all(files.map((file) => file!.body.cancel()));
  });

  test.each<{ name: string; resumed: RequestListener; failure: object }>([
    { name: "has changed", resumed: (_, res) => void res.writeHead(412).end(errorXml("PreconditionFailed")), failure: { status: 412 } },
    { name: "is gone", resumed: (_, res) => void res.writeHead(404).end(errorXml("NoSuchKey")), failure: { status: 404 } },
    { name: "comes back whole", resumed: (_, res) => void res.writeHead(200, { ETag: '"v1"', "Content-Length": large.byteLength }).end(large), failure: { code: "ResumeMismatch" } },
    {
      name: "comes back from another byte",
      resumed: (_, res) => {
        const headers = { ETag: '"v1"', "Content-Range": `bytes 0-9/${large.byteLength}`, "Content-Length": 10 };
        res.writeHead(206, headers).end("0123456789");
      },
      failure: { code: "ResumeMismatch" },
    },
    { name: "comes back as another version", resumed: object(large, { etag: '"v2"' }), failure: { code: "ResumeMismatch" } },
  ])("fails when the object $name", async ({ resumed, failure }) => {
    const { storage, disconnected } = await setUp(object(large, { etag: '"v1"', resumed }));
    const file = await storage.get("a");
    await disconnected();
    await expect(countBytes(file!.body)).rejects.toMatchObject({ name: "S3Error", ...failure });
  });

  test.each([undefined, 'W/"v1"'])("fails without asking again when the etag is %s", async (etag) => {
    const { store, storage, disconnected } = await setUp(object(large, { etag }));
    const file = await storage.get("a");
    await disconnected();
    await expect(countBytes(file!.body)).rejects.toMatchObject({ name: "S3Error", code: "NotResumable" });
    expect(store.requests).toHaveLength(1);
  });

  test("leaves no connection when it is cancelled while continuing", async () => {
    let answer = () => {};
    const serve = object(large, { etag: '"v1"' });
    const { store, storage, disconnected } = await setUp(
      object(large, { etag: '"v1"', resumed: (req, res) => void (answer = () => serve(req, res)) }),
      { idleMs: 200 },
    );
    const reader = (await storage.get("a"))!.body.getReader();
    await disconnected();
    const reading = (async () => {
      while (!(await reader.read()).done);
    })();
    await vi.waitFor(() => expect(store.requests).toHaveLength(2));
    await reader.cancel();
    await reading;
    answer();
    await sleep(100);
    expect(await store.openConnections()).toBe(0);
  });
});

describe("a store that stops sending", () => {
  const stalled: RequestListener = (_, res) => void res.writeHead(200, { "Content-Length": 100 }).write("x");

  test("fails the read that waits for it, and closes the connection", async () => {
    const { storage, disconnected } = await setUp(stalled, { idleMs: 10_000, responseMs: 60 });
    const file = await storage.get("a");
    await expect(readText(file!.body)).rejects.toMatchObject({ name: "S3Error", code: "ResponseTimeout" });
    await disconnected();
  });

  test("has longer than an idle reader has", async () => {
    const { store, storage } = await setUp((_, res) => {
      res.writeHead(200, { "Content-Length": 2 }).write("a");
      setTimeout(() => res.end("b"), IDLE * 4);
    });
    expect(await readText((await storage.get("a"))!.body)).toBe("ab");
    expect(store.requests).toHaveLength(1);
  });
});
