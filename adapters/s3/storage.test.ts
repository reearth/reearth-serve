import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import { bytes, readText, streamOf } from "../contract/bytes";
import { S3Client } from "./client";
import { ACCESS_KEY_ID, errorXml, fakeStore, SECRET } from "./fake-store";
import { S3Error } from "./error";
import { S3FileStorage } from "./storage";

const UNSTORABLE = ["", ".", "..", "a/../b", "../other/a", "a/./b", "a/..", "a\0b", "a\ud800b", "k".repeat(1025)];

/** A stream that never ends, and records whether it was cancelled. */
function endless(): { body: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise((resolve) => setImmediate(resolve));
      controller.enqueue(new Uint8Array(64 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

/** Refuse without closing: a connection closed on unread data can lose the answer. */
function refuse(req: IncomingMessage, res: ServerResponse): void {
  req.resume();
  const answer = errorXml("AccessDenied");
  res.writeHead(403, { "Content-Length": answer.length }).write(answer);
}

describe("keys no object can have", () => {
  test.each(UNSTORABLE)("%j never reaches the store", async (key) => {
    const store = await fakeStore((_, res) => void res.end());
    const storage = new S3FileStorage(store.client);
    expect(await storage.get(key)).toBeNull();
    expect(await storage.get(key, { offset: 0, length: 0 })).toBeNull();
    expect(await storage.head(key)).toBeNull();
    const { body, cancelled } = endless();
    await expect(storage.put(key, body, "text/plain", 1)).rejects.toThrow("cannot be stored");
    expect(cancelled()).toBe(true);
    await expect(storage.delete(key)).rejects.toThrow("cannot be stored");
    await expect(storage.deleteMany([key])).rejects.toThrow("cannot be stored");
    expect(store.requests).toEqual([]);
  });

  test("the longest key S3 allows is sent", async () => {
    const store = await fakeStore((_, res) => void res.writeHead(204).end());
    await new S3FileStorage(store.client).delete("k".repeat(1024));
    expect(store.requests).toHaveLength(1);
  });
});

describe("reading", () => {
  test.each([["5000", 5000], [undefined, undefined], ["", undefined], ["-1", undefined], ["1e3", undefined], ["9".repeat(20), undefined]])(
    "an original size stored as %j reads as %s", async (stored, size) => {
      const store = await fakeStore((_, res) => {
        res.writeHead(200, { "Content-Length": 1, ...(stored !== undefined && { "x-amz-meta-original-size": stored }) }).end("x");
      });
      const file = await new S3FileStorage(store.client).get("k");
      expect(file!.originalSize).toBe(size);
      await file!.body.cancel();
    });

  test("a response cut short fails the stream", async () => {
    const store = await fakeStore((_, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.write("only this", () => res.destroy());
    });
    const file = await new S3FileStorage(store.client).get("a");
    await expect(readText(file!.body)).rejects.toMatchObject({ name: "S3Error" });
  });

  test("cancelling a body closes its connection", async () => {
    const store = await fakeStore((_, res) => {
      res.writeHead(200, { "Content-Length": String(1024 ** 3) });
      res.write(new Uint8Array(1024));
    });
    const storage = new S3FileStorage(store.client);
    const reader = (await storage.get("a"))!.body.getReader();
    await reader.read();
    const pending = reader.read();
    await reader.cancel();
    expect((await pending).done).toBe(true);
    await (await storage.get("a"))!.body.cancel();
    await vi.waitFor(async () => expect(await store.openConnections()).toBe(0));
  });

  test("a redirect is an error and is not followed", async () => {
    const store = await fakeStore((_, res) => void res.writeHead(307, { Location: "/elsewhere" }).end());
    await expect(new S3FileStorage(store.client).get("a")).rejects.toMatchObject({ status: 307 });
    expect(store.requests).toHaveLength(1);
  });

  test("a file stored with gzip is read as stored, from a store that unpacks it for others", async () => {
    const packed = gzipSync("<h1>hello</h1>");
    // As Cloud Storage does.
    const store = await fakeStore((req, res) => {
      if (!req.headers["accept-encoding"]?.includes("gzip")) return void res.writeHead(200, { "Transfer-Encoding": "chunked" }).end("<h1>hello</h1>");
      res.writeHead(200, { "Content-Encoding": "gzip", "Content-Length": packed.byteLength, ETag: '"e"' }).end(req.method === "GET" ? packed : undefined);
    });
    const storage = new S3FileStorage(store.client);
    const file = await storage.get("index.html");
    expect(file).toMatchObject({ contentEncoding: "gzip", size: packed.byteLength });
    expect(Buffer.from(await new Response(file?.body).arrayBuffer())).toEqual(packed);
    expect(await storage.head("index.html")).toMatchObject({ contentEncoding: "gzip", size: packed.byteLength });
    // A proxy on the way may change the header, so the signature must not cover it.
    expect(store.requests[0].headers.authorization).not.toContain("accept-encoding");
  });

  test("a reason that arrives with gzip is understood", async () => {
    const store = await fakeStore((_, res) => void res.writeHead(404, { "Content-Encoding": "gzip" }).end(gzipSync(errorXml("NoSuchBucket"))));
    await expect(new S3FileStorage(store.client).get("a")).rejects.toMatchObject({ code: "NoSuchBucket" });
  });

  test("a body of unknown length is refused", async () => {
    const store = await fakeStore((_, res) => {
      res.write("chunk");
      res.end();
    });
    await expect(new S3FileStorage(store.client).get("a")).rejects.toMatchObject({ code: "MissingContentLength" });
  });

  test("a store that ignores a range is an error unless the range is the whole object", async () => {
    const store = await fakeStore((_, res) => void res.writeHead(200, { "Content-Length": "4" }).end("data"));
    const storage = new S3FileStorage(store.client);
    await expect(storage.get("a", { offset: 1, length: 2 })).rejects.toMatchObject({ code: "RangeIgnored" });
    const whole = await storage.get("a", { offset: 0, length: 9 });
    expect(whole!.range).toEqual({ offset: 0, length: 4, totalSize: 4 });
    expect(await readText(whole!.body)).toBe("data");
  });

  test.each([
    { name: "no length", range: "bytes 2-5/10", length: undefined },
    { name: "another length than its range", range: "bytes 2-5/10", length: 3 },
    { name: "another start", range: "bytes 3-5/10", length: 3 },
    { name: "more than was asked for", range: "bytes 2-6/10", length: 5 },
    { name: "a range past its own end", range: "bytes 2-5/4", length: 4 },
    { name: "no range", range: undefined, length: 4 },
  ])("a partial response with $name is an error", async ({ range, length }) => {
    const store = await fakeStore((_, res) => {
      res.writeHead(206, { ...(range && { "Content-Range": range }), ...(length && { "Content-Length": length }) });
      res.end("x".repeat(length ?? 4));
    });
    const get = new S3FileStorage(store.client).get("a", { offset: 2, length: 4 });
    await expect(get).rejects.toMatchObject({ name: "S3Error", status: 206 });
  });

  test("a partial response to a request for everything is an error", async () => {
    const store = await fakeStore((_, res) => {
      res.writeHead(206, { "Content-Range": "bytes 0-3/10", "Content-Length": 4 }).end("data");
    });
    await expect(new S3FileStorage(store.client).get("a")).rejects.toMatchObject({ name: "S3Error", status: 206 });
  });

  test("a 404 that is not the store's own is an error, except where it cannot say", async () => {
    const store = await fakeStore((_, res) => void res.writeHead(404).end("404 page not found"));
    const storage = new S3FileStorage(store.client);
    await expect(storage.get("a")).rejects.toMatchObject({ status: 404 });
    await expect(storage.delete("a")).rejects.toMatchObject({ status: 404 });
    await expect(storage.deleteMany(["a"])).rejects.toMatchObject({ status: 404 });
    expect(await storage.head("a")).toBeNull();
  });

  test.each([
    { status: 404, code: "NoSuchKey", missing: true },
    { status: 400, code: "KeyTooLongError", missing: true },
    { status: 404, code: "NoSuchBucket", missing: false },
    { status: 403, code: "AccessDenied", missing: false },
    { status: 400, code: "AuthorizationHeaderMalformed", missing: false },
  ])("get treats $status $code as missing: $missing", async ({ status, code, missing }) => {
    const store = await fakeStore((_, res) => void res.writeHead(status).end(errorXml(code)));
    const file = new S3FileStorage(store.client).get("a");
    if (missing) expect(await file).toBeNull();
    else await expect(file).rejects.toMatchObject({ status, code });
  });

  test("head reports a refusal as an error, and names the reason for a 400", async () => {
    let status = 403;
    const store = await fakeStore((_, res) => void res.writeHead(status).end(errorXml("AuthorizationHeaderMalformed")));
    const storage = new S3FileStorage(store.client);
    await expect(storage.head("a")).rejects.toMatchObject({ status: 403 });
    status = 400;
    await expect(storage.head("a")).rejects.toMatchObject({ status: 400, code: "AuthorizationHeaderMalformed" });
  });
});

describe("retries and timeouts", () => {
  test.each([500, 502, 503, 504])("a %i is retried until it succeeds", async (status) => {
    let failures = 2;
    const store = await fakeStore((_, res) => {
      if (failures-- > 0) res.writeHead(status).end(errorXml("SlowDown"));
      else res.end("ok");
    });
    expect(await readText((await new S3FileStorage(store.client).get("a"))!.body)).toBe("ok");
    expect(store.requests).toHaveLength(3);
  });

  test("a dropped connection is retried", async () => {
    let failures = 1;
    const store = await fakeStore((req, res) => {
      if (failures-- > 0) req.socket.destroy();
      else res.end("ok");
    });
    expect(await readText((await new S3FileStorage(store.client).get("a"))!.body)).toBe("ok");
  });

  test("retries stop after the last delay, and a refusal is not retried", async () => {
    let status = 503;
    const store = await fakeStore((_, res) => void res.writeHead(status).end());
    const storage = new S3FileStorage(store.client);
    await expect(storage.get("a")).rejects.toMatchObject({ status: 503 });
    expect(store.requests).toHaveLength(3);
    status = 403;
    await expect(storage.get("a")).rejects.toMatchObject({ status: 403 });
    expect(store.requests).toHaveLength(4);
  });

  test("an upload is sent once", async () => {
    const store = await fakeStore((req, res) => {
      req.resume().on("end", () => res.writeHead(503).end());
    });
    const put = new S3FileStorage(store.client).put("a", streamOf(bytes("x")), "text/plain", 1);
    await expect(put).rejects.toMatchObject({ status: 503 });
    expect(store.requests).toHaveLength(1);
  });

  test("a store that never answers, or stops in the middle of a listing, times out", async () => {
    const store = await fakeStore(
      (req, res) => {
        if (req.url?.includes("list-type")) res.write("<ListBucketResult>");
      },
      { readMs: 50, responseMs: 50 },
    );
    const storage = new S3FileStorage(store.client);
    await expect(storage.get("a")).rejects.toMatchObject({ code: "ResponseTimeout" });
    await expect(storage.put("a", streamOf(bytes("x")), "text/plain", 1)).rejects.toMatchObject({ code: "ResponseTimeout" });
    await expect(storage.list("a")).rejects.toMatchObject({ code: "ResponseTimeout" });
  });

  test("a read that is never answered lets go of its connection long before a write would", async () => {
    const store = await fakeStore((req) => void req.resume(), { readMs: 50, responseMs: 60_000 });
    const storage = new S3FileStorage(store.client);
    await expect(storage.head("a")).rejects.toMatchObject({ code: "ResponseTimeout" });
    await expect(storage.get("a")).rejects.toMatchObject({ code: "ResponseTimeout" });
    await vi.waitFor(async () => expect(await store.openConnections()).toBe(0));
  });

  test("a read that gets an error without its end is given up as soon", async () => {
    const store = await fakeStore((_, res) => void res.writeHead(403).write("<Error>"), { readMs: 50, responseMs: 60_000 });
    await expect(new S3FileStorage(store.client).get("a")).rejects.toMatchObject({ status: 403 });
  });

  test("a listing may take longer to answer than a read", async () => {
    const xml = "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
    const store = await fakeStore((_, res) => void setTimeout(() => res.end(xml), 200), { readMs: 50 });
    expect((await new S3FileStorage(store.client).list("a")).keys).toEqual([]);
  });

  test("a write may take longer to answer than a read", async () => {
    const store = await fakeStore((req, res) => void req.resume().on("end", () => setTimeout(() => res.end(), 200)), { readMs: 50 });
    await new S3FileStorage(store.client).put("a", streamOf(bytes("x")), "text/plain", 1);
  });

  test("a server that accepts the connection but not TLS times out", async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const { config } = await fakeStore(() => {});
    const client = new S3Client({ ...config, endpoint: `https://127.0.0.1:${port}` }, { connectMs: 50 });
    await expect(new S3FileStorage(client).get("a")).rejects.toMatchObject({ code: "ConnectTimeout" });
    server.close();
  });

  test("the limit for connecting does not cut a slow upload", async () => {
    const store = await fakeStore((req, res) => void req.resume().on("end", () => res.end()), { connectMs: 50 });
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await sleep(60);
        if (chunks++ < 3) controller.enqueue(bytes("x"));
        else controller.close();
      },
    });
    await new S3FileStorage(store.client).put("a", body, "text/plain", 3);
  });

  test("a store that stops reading an upload times out", async () => {
    // Reading again later is how the server notices whether the client hung up.
    const store = await fakeStore((req) => void setTimeout(() => req.resume(), 400), { responseMs: 100 });
    const { body, cancelled } = endless();
    const put = new S3FileStorage(store.client).put("a", body, "text/plain", 1024 ** 3);
    await expect(put).rejects.toMatchObject({ name: "S3Error", code: "ResponseTimeout" });
    expect(cancelled()).toBe(true);
    await vi.waitFor(async () => expect(await store.openConnections()).toBe(0));
  });

  test("a large chunk may take longer than the limit while the store keeps reading", async () => {
    const store = await fakeStore(
      async (req, res) => {
        for await (const _ of req) await sleep(15);
        res.end();
      },
      { responseMs: 1000 },
    );
    const size = 10 * 1024 * 1024;
    const started = performance.now();
    await new S3FileStorage(store.client).put("a", streamOf(new Uint8Array(size)), "text/plain", size);
    expect(performance.now() - started).toBeGreaterThan(1000);
  });

  test("the caller's own stream may be slow", async () => {
    const store = await fakeStore((req, res) => void req.resume().on("end", () => res.end()), { responseMs: 50 });
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await sleep(150);
        if (chunks++ < 2) controller.enqueue(bytes("x"));
        else controller.close();
      },
    });
    await new S3FileStorage(store.client).put("a", body, "text/plain", 2);
  });

  test("a long response with nothing to say is cut off", async () => {
    const store = await fakeStore((_, res) => {
      const more = () => void (res.destroyed || res.write(new Uint8Array(65_536), () => setImmediate(more)));
      more();
    });
    await new S3FileStorage(store.client).delete("a");
    await vi.waitFor(async () => expect(await store.openConnections()).toBe(0), 4000);
  });

  test("an unfinished response with nothing to say is cut off", async () => {
    const store = await fakeStore((_, res) => void res.write("x"), { responseMs: 100 });
    await new S3FileStorage(store.client).delete("a");
    await vi.waitFor(async () => expect(await store.openConnections()).toBe(0), 4000);
  });
});

describe("writing", () => {
  test.each([1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])("a size of %s is refused before reading", async (size) => {
    const store = await fakeStore((_, res) => void res.end());
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull: () => void pulled++ }, { highWaterMark: 0 });
    await expect(new S3FileStorage(store.client).put("a", body, "text/plain", size)).rejects.toThrow(RangeError);
    expect(pulled).toBe(0);
    expect(store.requests).toEqual([]);
  });

  test("an upload is not lost to a connection the store has closed", async () => {
    const used = new WeakSet<object>();
    const store = await fakeStore((req, res) => {
      if (used.has(req.socket)) return void req.socket.destroy();
      used.add(req.socket);
      req.resume().on("end", () => res.end("ok"));
    });
    const storage = new S3FileStorage(store.client);
    await readText((await storage.get("a"))!.body);
    await storage.put("a", streamOf(bytes("x")), "text/plain", 1);
  });

  test("5 GiB, the most S3 takes in one request, is the default limit for one", async () => {
    const store = await fakeStore(refuse);
    const storage = new S3FileStorage(store.client);
    for (const size of [5 * 1024 ** 3, 5 * 1024 ** 3 + 1]) {
      await expect(storage.put("a", endless().body, "text/plain", size)).rejects.toMatchObject({ status: 403 });
    }
    expect(store.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["PUT /bkt/a", "POST /bkt/a?uploads="]);
  });

  test("sends the exact length, unchunked, with the content headers", async () => {
    let received = "";
    const store = await fakeStore(async (req, res) => {
      for await (const chunk of req) received += chunk;
      res.end();
    });
    const body = streamOf(bytes("ab"), bytes(""), bytes("cde"));
    await new S3FileStorage(store.client).put("a", body, "text/plain", 5, { contentEncoding: "gzip" });
    expect(received).toBe("abcde");
    const [{ headers }] = store.requests;
    expect(headers).toMatchObject({ "content-length": "5", "content-type": "text/plain", "content-encoding": "gzip" });
    expect(headers["transfer-encoding"]).toBeUndefined();
  });

  test("a refusal in the middle of an upload is reported, and the caller's stream is cancelled", async () => {
    const store = await fakeStore(refuse);
    const { body, cancelled } = endless();
    const put = new S3FileStorage(store.client).put("a", body, "text/plain", 1024 ** 3);
    await expect(put).rejects.toMatchObject({ status: 403, code: "AccessDenied" });
    expect(cancelled()).toBe(true);
    await vi.waitFor(async () => expect(await store.openConnections()).toBe(0));
  });

  test("a refusal that also closes the connection fails the upload, whether or not its status arrives", async () => {
    const store = await fakeStore((req, res) => void res.writeHead(403).end(() => req.socket.destroy()));
    const { body, cancelled } = endless();
    const put = new S3FileStorage(store.client).put("a", body, "text/plain", 1024 ** 3);
    const error = await put.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(S3Error);
    expect([403, null]).toContain((error as S3Error).status);
    expect(cancelled()).toBe(true);
  });

  test("a success before the body was read does not count as stored", async () => {
    let hangUp = () => {};
    const hungUp = new Promise<void>((resolve) => (hangUp = resolve));
    const store = await fakeStore((req, res) => {
      req.socket.on("close", () => setTimeout(hangUp, 50));
      res.writeHead(200, { Connection: "close" }).end(() => req.socket.destroy());
    });
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (chunks++ > 0) await hungUp;
        controller.enqueue(bytes("x"));
      },
    });
    const put = new S3FileStorage(store.client).put("a", body, "text/plain", 1024);
    await expect(put).rejects.toMatchObject({ name: "S3Error", code: "BodyNotRead" });
  });

  test.each([
    { name: "a failed part", failing: "partNumber=2" },
    { name: "a failed completion", failing: "complete" },
  ])("$name aborts the multipart upload and reports the original error", async ({ failing }) => {
    const store = await fakeStore((req, res) => {
      req.resume().on("end", () => {
        const url = req.url ?? "";
        if (req.method === "DELETE") return void res.writeHead(500).end(errorXml("AbortFailed"));
        if (url.includes("uploads=")) return void res.end("<R><UploadId>u1</UploadId></R>");
        if (url.includes(failing) || req.method === "POST") return void res.writeHead(400).end(errorXml("BadPart"));
        res.writeHead(200, { ETag: '"e"' }).end();
      });
    });
    const storage = new S3FileStorage(store.client, { maxSinglePutBytes: 4, partBytes: 4 });
    const put = storage.put("a", streamOf(bytes("123456789")), "text/plain", 9);
    await expect(put).rejects.toMatchObject({ code: "BadPart" });
    expect(store.requests.at(-1)).toMatchObject({ method: "DELETE", url: "/bkt/a?uploadId=u1" });
  });

  test("parts grow so that a large object needs no more than 10,000 of them", async () => {
    const store = await fakeStore((req, res) => {
      req.resume().on("end", () => {
        if (req.url?.includes("uploads=")) res.end("<R><UploadId>u1</UploadId></R>");
        else res.writeHead(400).end();
      });
    });
    const storage = new S3FileStorage(store.client, { maxSinglePutBytes: 1, partBytes: 1 });
    await expect(storage.put("a", streamOf(new Uint8Array(20_001)), "text/plain", 20_001)).rejects.toThrow();
    expect(store.requests[1]).toMatchObject({ method: "PUT", headers: { "content-length": "3" } });
  });
});

describe("listing and deleting", () => {
  const listing = (inner: string) => `<ListBucketResult>${inner}</ListBucketResult>`;

  test.each([
    "",
    "<html><body>It works</body></html>",
    errorXml("InternalError"),
    "<ListBucketResult><Contents><Key>a/1</Key></Contents><Contents><Key>a/",
  ])(
    "a success that is not a whole listing is an error: %j",
    async (answer) => {
      const store = await fakeStore((_, res) => void res.end(answer));
      await expect(new S3FileStorage(store.client).list("a/")).rejects.toMatchObject({ name: "S3Error", status: 200 });
    },
  );

  test("a key outside the prefix is an error", async () => {
    const store = await fakeStore((_, res) => {
      res.end(listing("<Contents><Key>a/1</Key></Contents><Contents><Key>b/1</Key></Contents>"));
    });
    await expect(new S3FileStorage(store.client).list("a/")).rejects.toMatchObject({ code: "KeyOutsidePrefix" });
  });

  test("a truncated page without a cursor is an error", async () => {
    const store = await fakeStore((_, res) => void res.end(listing("<IsTruncated>true</IsTruncated>")));
    await expect(new S3FileStorage(store.client).list("a/")).rejects.toMatchObject({ code: "MissingContinuationToken" });
  });

  test("the prefix and the cursor reach the store encoded, with %20 for a space", async () => {
    const store = await fakeStore((_, res) => void res.end(listing("")));
    await new S3FileStorage(store.client).list("a b+c&d", { cursor: "t+/ =", limit: 7 });
    expect(store.requests[0].url).toContain("prefix=a%20b%2Bc%26d");
    expect(store.requests[0].url).toContain("continuation-token=t%2B%2F%20%3D");
    expect(store.requests[0].url).toContain("max-keys=7");
  });

  test("deleteMany tries every key, 16 at a time, and fails if one failed", async () => {
    let active = 0;
    let most = 0;
    const store = await fakeStore((req, res) => {
      most = Math.max(most, ++active);
      setTimeout(() => {
        active--;
        res.writeHead(req.url === "/bkt/3" ? 403 : 204).end();
      }, 5);
    });
    const keys = Array.from({ length: 50 }, (_, i) => String(i));
    await expect(new S3FileStorage(store.client).deleteMany(keys)).rejects.toMatchObject({ status: 403 });
    expect(new Set(store.requests.map((r) => r.url))).toEqual(new Set(keys.map((k) => `/bkt/${k}`)));
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(16);
  });
});

describe("what a failure reveals", () => {
  test("errors and adapters print no credential, signature, key or response body", async () => {
    const store = await fakeStore((req, res) => {
      const echoed = `${req.headers.authorization} ${ACCESS_KEY_ID} private-name string-to-sign exceeds declared Content-Length`;
      const answer = `<Error><Code>SignatureDoesNotMatch</Code><StringToSign>${echoed}</StringToSign></Error>`;
      req.resume().on("end", () => res.writeHead(403).end(answer));
    });
    const storage = new S3FileStorage(store.client);
    const shown: unknown[] = [store.client, storage];
    for (const attempt of [
      () => storage.get("private-name"),
      () => storage.list("private-name"),
      () => storage.put("private-name", streamOf(bytes("x")), "text/plain", 1),
    ]) {
      const error = await attempt().catch((e: unknown) => e);
      expect(error).toMatchObject({ name: "S3Error", code: "SignatureDoesNotMatch" });
      shown.push(error);
    }
    for (const value of shown) {
      const text = inspect(value, { depth: 10, showHidden: true }) + JSON.stringify(value);
      for (const secret of [SECRET, ACCESS_KEY_ID, "Signature=", "private-name", "string-to-sign", "exceeds", "declared"]) {
        expect(text).not.toContain(secret);
      }
    }
  });

  test("a store that cannot be reached gives an error without its key", async () => {
    const store = await fakeStore((req) => void req.socket.destroy());
    const error = await new S3FileStorage(store.client).get("private-name").catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "S3Error", status: null, code: "ECONNRESET" });
    expect(inspect(error, { showHidden: true })).not.toContain("private-name");
  });
});

test("by default a store gets 10 s to connect, 30 s to answer a read and 120 s to act otherwise, and an unread body 5 s", async () => {
  const { client } = await fakeStore((_, res) => void res.end());
  expect(client.timeouts).toEqual({ connectMs: 10_000, readMs: 30_000, responseMs: 120_000, idleMs: 5_000 });
});
