/**
 * The CLI's side of ADR-017 P5: what it declares, that it always sends the
 * whole file, and how it reacts to each 409. `fetch` is replaced by a scripted
 * server that records every request, so each test reads as "the server
 * answered X, the CLI then sent Y".
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { UnsecuredJWT } from "jose";

const saved = vi.hoisted(() => ({ session: "s1", login: null as string | null, wait: undefined as Promise<void> | undefined }));
const bearer = (sub: string, exp = 0) => `Bearer ${new UnsecuredJWT({ sub, exp }).encode()}`;

vi.mock("./helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./helpers")>()),
  commonHeaders: async () => {
    await saved.wait;
    return saved.login ? { Authorization: saved.login } : { "X-Session-Id": saved.session };
  },
  adoptSessionId: () => {},
}));

const {
  bufferSource, preparePayload, uploadDirect, uploadVersionDirect, uploadVersionViaSession, uploadViaSession, withLargeFile,
} = await import("./transfer");
const { sha256File, EMPTY_SHA256 } = await import("./hash");

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

type Reply = { status: number; json?: unknown; headers?: Record<string, string> };

/** A fake server: `respond` sees each request and answers it; all requests are kept. */
function fakeServer(respond: (req: Recorded, index: number) => Reply) {
  const requests: Recorded[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    init.signal?.throwIfAborted();
    const body = init.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : new Uint8Array(0);
    const req: Recorded = {
      method: init.method ?? "GET",
      url: String(url),
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      body,
    };
    requests.push(req);
    const reply = respond(req, requests.length - 1);
    init.signal?.throwIfAborted();
    return new Response(reply.json === undefined ? null : JSON.stringify(reply.json), {
      status: reply.status, headers: { "Content-Type": "application/json", ...reply.headers },
    });
  }));
  return requests;
}

/** The calls that cancel an upload, and all others. */
const cancels = (requests: Recorded[]) => requests.filter(({ method }) => method === "DELETE");
const sent = (requests: Recorded[]) => requests.filter(({ method }) => method !== "DELETE");

const deps = () => ({ sleep: vi.fn(async (_ms: number) => {}), log: vi.fn(), now: () => 0 });
const assetResult = { asset: { id: "a1" }, url: "http://x/files/a1/f" };
const conflict = (code: string) => ({ status: 409, json: { error: code, code } });

beforeEach(() => {
  saved.session = "s1";
  saved.login = null;
  saved.wait = undefined;
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("preparePayload", () => {
  test("hashes the bytes sent: the gzipped ones for a file the CLI compresses", () => {
    const raw = new TextEncoder().encode(JSON.stringify({ features: "x".repeat(4000) }));
    const p = preparePayload("data.geojson", "application/geo+json", raw);
    expect(p.encoding).toBe("gzip");
    expect(new Uint8Array(gunzipSync(p.data))).toEqual(raw);
    expect(p.sha256).toBe(sha256(p.data));
    expect(p.sha256).not.toBe(sha256(raw));
    expect(p.originalSize).toBe(raw.byteLength);
  });

  test("leaves an incompressible file as it is", () => {
    const raw = new Uint8Array(5000).fill(7);
    const p = preparePayload("photo.png", "image/png", raw);
    expect(p.encoding).toBe("identity");
    expect(p.data).toBe(raw);
    expect(p.sha256).toBe(sha256(raw));
  });
});

describe("direct uploads", () => {
  test("encodes the filename once for direct uploads and versions", async () => {
    const requests = fakeServer(() => ({ status: 201, json: assetResult }));
    const p = preparePayload(" 東京 100% %2F.txt ", "text/plain", new Uint8Array([1]));
    await uploadDirect("http://srv", p, deps());
    await uploadVersionDirect("http://srv", "a1", p, 60_000, deps());
    const header = "%20%E6%9D%B1%E4%BA%AC%20100%25%20%252F.txt%20";
    expect(requests.map(r => r.headers["X-Filename"])).toEqual([header, header]);
  });

  test("a small file is sent once, with its hash and its encoding", async () => {
    const requests = fakeServer(() => ({ status: 201, json: assetResult }));
    const p = preparePayload("data.json", "application/json", new TextEncoder().encode("{}".repeat(1000)));
    await uploadDirect("http://srv", p, deps());
    expect(requests).toHaveLength(1);
    expect(requests[0].headers["X-Content-SHA256"]).toBe(p.sha256);
    expect(requests[0].headers["Content-Encoding"]).toBe("gzip");
    expect(requests[0].headers["X-Original-Size"]).toBe("2000");
    expect(requests[0].body).toEqual(p.data);
  });

  test("an empty file declares the hash of zero bytes", async () => {
    const requests = fakeServer(() => ({ status: 201, json: assetResult }));
    await uploadDirect("http://srv", preparePayload("empty.bin", "application/octet-stream", new Uint8Array(0)), deps());
    expect(requests[0].headers["X-Content-SHA256"]).toBe(EMPTY_SHA256);
    expect(requests[0].headers["Content-Length"]).toBe("0");
  });

  test("a large file is sent whole in one request, never as a hash-only probe", async () => {
    const requests = fakeServer(() => ({ status: 201, json: assetResult }));
    const size = 2 * 1024 * 1024;
    const p = preparePayload("big.zip", "application/zip", new Uint8Array(size).fill(1));
    expect(await uploadDirect("http://srv", p, deps())).toEqual(assetResult);
    expect(requests).toHaveLength(1);
    expect(requests[0].headers["Content-Length"]).toBe(String(size));
    expect(requests[0].body.byteLength).toBe(size);
    expect(requests[0].headers["X-Content-SHA256"]).toBe(p.sha256);
  });

  test("a 422 is not followed by another request", async () => {
    const requests = fakeServer(() => ({ status: 422, json: { error: "mismatch", code: "checksum_mismatch" } }));
    const p = preparePayload("big.zip", "application/zip", new Uint8Array(2 * 1024 * 1024).fill(1));
    await expect(uploadDirect("http://srv", p, deps())).rejects.toMatchObject({ status: 422, code: "checksum_mismatch" });
    expect(requests).toHaveLength(1);
  });

  test("blob_unavailable is retried, then given up", async () => {
    const d = deps();
    const requests = fakeServer(() => conflict("blob_unavailable"));
    const p = preparePayload("a.bin", "application/octet-stream", new Uint8Array(10));
    await expect(uploadDirect("http://srv", p, d)).rejects.toMatchObject({ status: 409, code: "blob_unavailable" });
    expect(requests).toHaveLength(3);
  });
});

describe("new versions while the first upload is verified", () => {
  const p = () => preparePayload("v.bin", "application/octet-stream", new Uint8Array(10));

  test("waits for the asset to be verified, polling the asset, then uploads", async () => {
    let integrity = "pending";
    let polls = 0;
    const requests = fakeServer((req) => {
      if (req.method === "GET") {
        if (++polls === 2) integrity = "verified";
        return { status: 200, json: { asset: { id: "a1", integrity } } };
      }
      return integrity === "pending"
        ? conflict("upload_under_verification")
        : { status: 201, json: { version: { id: "v1", version: 2 }, url: "u" } };
    });
    const d = deps();
    const result = await uploadVersionDirect("http://srv", "a1", p(), 60_000, d);
    expect(result.version.id).toBe("v1");
    expect(requests.map((r) => r.method)).toEqual(["POST", "GET", "GET", "POST"]);
    expect(d.sleep).toHaveBeenCalledTimes(2);
  });

  test("says so when the first upload was rejected and the asset is gone", async () => {
    fakeServer((req) => (req.method === "GET" ? { status: 404, json: { error: "Asset not found" } } : conflict("upload_under_verification")));
    await expect(uploadVersionDirect("http://srv", "a1", p(), 60_000, deps())).rejects.toMatchObject({ fields: { status: 404 }, message: expect.stringMatching(/failed verification/) });
  });

  const viaSession = () => {
    const { data, ...rest } = p();
    return { ...rest, source: bufferSource(data) };
  };
  const ways: [string, () => Promise<unknown>][] = [
    ["directly", () => uploadVersionDirect("http://srv", "a1", p(), 60_000, deps())],
    ["through a session", () => uploadVersionViaSession("http://srv", "a1", viaSession(), 60_000, deps())],
  ];
  const verifiedAfter = (meanwhile: () => void) => {
    let refused = false;
    return fakeServer((req) => {
      if (req.method === "GET") return { status: 200, json: { asset: { integrity: "verified" } } };
      if (req.url === "http://store/put") return { status: 200 };
      if (!refused) {
        refused = true;
        meanwhile();
        return conflict("upload_under_verification");
      }
      return req.url.endsWith("/uploads")
        ? { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, contentEncoding: "identity" } }
        : { status: 201, json: { version: { id: "v1" }, url: "u" } };
    });
  };
  const callers = (requests: Recorded[]) =>
    [...new Set(requests.filter((r) => r.url.startsWith("http://srv")).map((r) => r.headers.Authorization ?? r.headers["X-Session-Id"]))];

  test.each(ways)("sent %s, a version keeps its session when another command signs in meanwhile", async (_, send) => {
    const requests = verifiedAfter(() => { saved.login = bearer("alice"); });
    await expect(send()).resolves.toMatchObject({ version: { id: "v1" } });
    expect(callers(requests)).toEqual(["s1"]);
  });

  test.each(ways)("sent %s, a version goes on with a renewed login of the same user", async (_, send) => {
    saved.login = bearer("alice");
    const requests = verifiedAfter(() => { saved.login = bearer("alice", 1); });
    await expect(send()).resolves.toMatchObject({ version: { id: "v1" } });
    expect(callers(requests)).toEqual([bearer("alice"), bearer("alice", 1)]);
  });

  test.each([["ends", null], ["changes to another user", bearer("bob")]])("stops and says so when the login %s", async (_, login) => {
    saved.login = bearer("alice");
    const requests = verifiedAfter(() => { saved.login = login; });
    await expect(uploadVersionDirect("http://srv", "a1", p(), 60_000, deps())).rejects.toThrow(/login ended or changed/);
    expect(requests).toHaveLength(1);
  });

  test("leaves it to the server to refuse a stored token that is not a JWT", async () => {
    saved.login = "Bearer opaque";
    fakeServer(() => ({ status: 401, json: { error: "Invalid token" } }));
    await expect(uploadVersionDirect("http://srv", "a1", p(), 60_000, deps())).rejects.toMatchObject({ status: 401 });
  });

  test("does not complete a version as another user who signed in during the upload", async () => {
    saved.login = bearer("alice");
    const requests = fakeServer((req) => {
      if (req.url === "http://store/put") saved.login = bearer("bob");
      return { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, contentEncoding: "identity" } };
    });
    await expect(uploadVersionViaSession("http://srv", "a1", viaSession(), 60_000, deps())).rejects.toThrow(/login ended or changed/);
    expect(requests.at(-1)!.url).toBe("http://store/put");
  });

  test("gives up at the deadline with an explanation", async () => {
    let t = 0;
    const d = { sleep: vi.fn(async (ms: number) => { t += ms; }), log: vi.fn(), now: () => t };
    const requests = fakeServer((req) => (req.method === "GET" ? { status: 200, json: { asset: { integrity: "pending" } } } : conflict("upload_under_verification")));
    await expect(uploadVersionDirect("http://srv", "a1", p(), 120_000, d)).rejects.toThrow(/still being verified.*asset show a1/);
    expect(t).toBe(120_000);
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(2);
  });

  test("reports a verification that stopped while it waited", async () => {
    let t = 0;
    const d = { sleep: vi.fn(async (ms: number) => { t += ms; }), log: vi.fn(), now: () => t };
    fakeServer((req) => (req.method === "GET"
      ? { status: 200, json: { asset: { integrity: "pending" } } }
      : conflict(t === 0 ? "upload_under_verification" : "verification_stopped")));
    await expect(uploadVersionDirect("http://srv", "a1", p(), 120_000, d)).rejects.toMatchObject({ code: "verification_stopped" });
  });

  test("does not wait for a verification that has stopped", async () => {
    const requests = fakeServer(() => conflict("verification_stopped"));
    await expect(uploadVersionDirect("http://srv", "a1", p(), 60_000, deps())).rejects.toMatchObject({ code: "verification_stopped" });
    expect(requests).toHaveLength(1);
  });

  test("a zero wait fails at once without polling", async () => {
    const requests = fakeServer(() => conflict("upload_under_verification"));
    await expect(uploadVersionDirect("http://srv", "a1", p(), 0, deps())).rejects.toMatchObject({
      fields: { status: 409, code: "upload_under_verification" }, message: expect.stringMatching(/still being verified/),
    });
    expect(requests).toHaveLength(1);
  });
});

describe("upload sessions", () => {
  test.each([
    ["the one the server started for it", { "X-Session-Id": "started" }, "started"],
    ["the one it was sent with", undefined, "s1"],
  ])("completes under %s, whatever another command saved since", async (_, headers, owner) => {
    const requests = fakeServer((req) => {
      if (req.url.endsWith("/uploads")) return { status: 201, headers, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, contentEncoding: "identity" } };
      saved.session = "another command";
      return { status: req.method === "PUT" ? 200 : 201, json: assetResult };
    });
    await uploadViaSession("http://srv", session(preparePayload("a.bin", "application/octet-stream", new Uint8Array(10))), deps());
    expect(requests.at(-1)).toMatchObject({ url: "http://srv/api/v1/assets/uploads/u1/complete", headers: { "X-Session-Id": owner } });
  });

  test("completes under its own session alone when another command signed in since", async () => {
    const requests = fakeServer((req) => {
      if (req.url.endsWith("/uploads")) return { status: 201, headers: { "X-Session-Id": "started" }, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, contentEncoding: "identity" } };
      saved.login = bearer("alice");
      return { status: req.method === "PUT" ? 200 : 201, json: assetResult };
    });
    await uploadViaSession("http://srv", session(preparePayload("a.bin", "application/octet-stream", new Uint8Array(10))), deps());
    const { headers } = requests.at(-1)!;
    expect(headers).toMatchObject({ "X-Session-Id": "started" });
    expect(headers).not.toHaveProperty("Authorization");
  });

  test("completes under the session the server started, also when a login was sent", async () => {
    saved.login = bearer("alice");
    const requests = fakeServer((req) => (req.url.endsWith("/uploads")
      ? { status: 201, headers: { "X-Session-Id": "started" }, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, contentEncoding: "identity" } }
      : { status: req.method === "PUT" ? 200 : 201, json: assetResult }));
    await uploadViaSession("http://srv", session(preparePayload("a.bin", "application/octet-stream", new Uint8Array(10))), deps());
    expect(requests.at(-1)!.headers).toMatchObject({ "X-Session-Id": "started" });
  });

  const session = (p: ReturnType<typeof preparePayload>) => ({
    fileName: p.fileName, contentType: p.contentType, originalSize: p.originalSize, encoding: p.encoding,
    sha256: p.sha256, source: bufferSource(p.data),
  });

  test("declares the hash and states the encoding it uploads", async () => {
    const requests = fakeServer((req) => {
      if (req.url.endsWith("/uploads")) {
        return { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: { "x-amz-checksum-sha256": "b64" }, contentEncoding: "gzip", expiresAt: 0 } };
      }
      if (req.url === "http://store/put") return { status: 200 };
      return { status: 201, json: assetResult };
    });
    const p = preparePayload("東京 100% %20.json", "application/json", new TextEncoder().encode("{}".repeat(1000)));
    await uploadViaSession("http://srv", session(p), deps());
    const init = JSON.parse(new TextDecoder().decode(requests[0].body));
    expect(init).toMatchObject({ filename: "東京 100% %20.json", sha256: p.sha256, contentEncoding: "gzip", size: 2000 });
    expect(requests[1].headers["x-amz-checksum-sha256"]).toBe("b64");
    expect(requests[1].body).toEqual(p.data);
  });

  test("a multipart session uploads every part and completes with their ETags", async () => {
    const requests = fakeServer((req) => {
      if (req.url.endsWith("/uploads")) {
        return { status: 201, json: { uploadId: "u1", parts: [{ partNumber: 1, url: "http://store/p1" }], expiresAt: 0 } };
      }
      if (req.url === "http://store/p1") return { status: 200, headers: { ETag: "\"e1\"" } };
      return { status: 201, json: assetResult };
    });
    const p = preparePayload("photo.png", "image/png", new Uint8Array(5000));
    expect(await uploadViaSession("http://srv", session(p), deps())).toEqual(assetResult);
    expect(requests[1].body).toEqual(p.data);
    expect(JSON.parse(new TextDecoder().decode(requests[2].body))).toEqual({ parts: [{ partNumber: 1, etag: "\"e1\"" }] });
  });

  test("refuses a server that ignored the stated encoding", async () => {
    fakeServer(() => ({ status: 201, json: { uploadId: "u1", parts: [{ partNumber: 1, url: "http://store/p1" }], contentEncoding: "gzip", expiresAt: 0 } }));
    const p = preparePayload("photo.png", "image/png", new Uint8Array(5000));
    await expect(uploadViaSession("http://srv", session(p), deps())).rejects.toThrow(/predates this CLI/);
  });

  describe("are cancelled", () => {
    const p = () => session(preparePayload("photo.png", "image/png", new Uint8Array(5000)));
    /** Starts `u1` for the session "started", and answers its store and its completion with `status`. */
    const serverWith = (status: (req: Recorded) => number) => fakeServer((req) => {
      if (req.url.endsWith("/uploads")) return { status: 201, headers: { "X-Session-Id": "started" }, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, expiresAt: 0 } };
      return { status: status(req), ...(req.method !== "DELETE" && { json: assetResult }) };
    });

    test.each([
      ["the store refuses the file", (req: Recorded) => (req.method === "PUT" ? 403 : 204), /Direct upload to storage failed/],
      ["the completion is refused", (req: Recorded) => (req.method === "PUT" ? 200 : req.method === "POST" ? 413 : 204), /Upload completion failed/],
      ["the cancel call gets no answer either", (req: Recorded) => {
        if (req.method === "DELETE") throw new TypeError("fetch failed");
        return 403;
      }, /Direct upload to storage failed/],
    ])("when %s, under the session that owns it, with the first error reported", async (_, status, error) => {
      const requests = serverWith(status);
      await expect(uploadViaSession("http://srv", p(), deps())).rejects.toThrow(error);
      expect(cancels(requests)).toMatchObject([{ url: "http://srv/api/v1/assets/uploads/u1", headers: { "X-Session-Id": "started" } }]);
    });

    test("not after it was completed, nor when none was started", async () => {
      const done = serverWith((req) => (req.method === "PUT" ? 200 : 201));
      await uploadViaSession("http://srv", p(), deps());
      const refused = fakeServer(() => ({ status: 413, json: { error: "full" } }));
      await expect(uploadViaSession("http://srv", p(), deps())).rejects.toThrow(/creation failed/);
      expect([...cancels(done), ...cancels(refused)]).toEqual([]);
      expect(process.listenerCount("SIGINT")).toBe(0);
    });

    test("once on Ctrl-C, and nothing else is sent", async () => {
      const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      const requests = serverWith((req) => {
        if (req.method === "PUT") process.emit("SIGINT");
        return req.method === "DELETE" ? 204 : 200;
      });
      const d = deps();
      await expect(uploadViaSession("http://srv", p(), d)).rejects.toThrow();
      expect(d.sleep).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(130);
      expect(requests.map(({ method }) => method)).toEqual(["POST", "PUT", "DELETE"]);
      expect(process.listenerCount("SIGINT")).toBe(0);
    });

    test("without another try of a part after Ctrl-C", async () => {
      vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      const requests = fakeServer((req) => {
        if (req.url.endsWith("/uploads")) return { status: 201, json: { uploadId: "u1", parts: [{ partNumber: 1, url: "http://store/p1" }], expiresAt: 0 } };
        if (req.method === "PUT") process.emit("SIGINT");
        return { status: req.method === "DELETE" ? 204 : 503 };
      });
      await expect(uploadViaSession("http://srv", p(), deps())).rejects.toThrow();
      expect(requests.map(({ method }) => method)).toEqual(["POST", "PUT", "DELETE"]);
    });

    test("without waiting longer than the limit, also for the headers of the call", async () => {
      const limit = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
      saved.login = "Bearer t";
      const requests = fakeServer((req) => {
        if (req.method === "POST") return { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, expiresAt: 0 } };
        // Refreshing a login can take long.
        saved.wait = new Promise(() => {});
        return { status: 403 };
      });
      const failed = expect(uploadViaSession("http://srv", p(), deps())).rejects.toThrow(/Direct upload to storage failed/);
      await vi.waitFor(() => expect(timeout).toHaveBeenCalled());
      limit.abort();
      await failed;
      expect(cancels(requests)).toEqual([]);
    });
  });

  describe("the single PUT", () => {
    const p = () => session(preparePayload("photo.png", "image/png", new Uint8Array(5000)));
    const store = (answers: (number | null)[]) => fakeServer((req) => {
      if (req.url.endsWith("/uploads")) {
        return { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: { "If-None-Match": "*" }, expiresAt: 0 } };
      }
      if (req.url !== "http://store/put") return { status: 201, json: assetResult };
      const status = answers.shift()!;
      if (status === null) throw new TypeError("fetch failed");
      return { status, json: {} };
    });

    test.each([[[null, 412]], [[null, 409, 412]], [[503, 200]], [[503, 412]], [[429, 200]]])("is sent again after a pause: %j", async (answers) => {
      const { length } = answers;
      const requests = store(answers);
      const d = deps();
      expect(await uploadViaSession("http://srv", p(), d)).toEqual(assetResult);
      expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
        "/api/v1/assets/uploads", ...Array.from({ length }, () => "/put"), "/api/v1/assets/uploads/u1/complete",
      ]);
      expect(requests[2]).toMatchObject({ headers: { "If-None-Match": "*" }, body: requests[1].body });
      expect(d.sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 5000].slice(0, length - 1));
    });

    test("is sent again when the body of a refusal breaks off", async () => {
      store([200]);
      const answer = vi.mocked(fetch).getMockImplementation()!;
      let broken = false;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (url !== "http://store/put" || broken) return answer(url, init);
        broken = true;
        return new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { status: 503 });
      }));
      expect(await uploadViaSession("http://srv", p(), deps())).toEqual(assetResult);
      expect(broken).toBe(true);
    });

    test.each([[[null, null, null], /fetch failed/], [[500, 503, 500], /failed \(500\)/]])("is sent three times at most: %j", async (answers, error) => {
      const requests = store(answers);
      await expect(uploadViaSession("http://srv", p(), deps())).rejects.toThrow(error);
      expect(sent(requests)).toHaveLength(4);
    });

    test.each([[[403]], [[412]], [[501]], [[429, 412]], [[409, 412]]])("is an error, and is not sent again: %j", async (answers) => {
      const { length } = answers;
      const requests = store(answers);
      await expect(uploadViaSession("http://srv", p(), deps())).rejects.toMatchObject({
        fields: { status: answers.at(-1) }, message: expect.stringMatching(/failed \((403|412|501)\)/),
      });
      expect(sent(requests)).toHaveLength(1 + length);
    });
  });

  test("blob_unavailable at completion starts a new session", async () => {
    let sessions = 0;
    const requests = fakeServer((req) => {
      if (req.url.endsWith("/uploads")) {
        sessions++;
        return sessions === 1
          ? { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, expiresAt: 0 } }
          : { status: 201, json: { uploadId: "u2", url: "http://store/put", method: "PUT", headers: {}, expiresAt: 0 } };
      }
      if (req.url.includes("/uploads/u1/complete")) return conflict("blob_unavailable");
      if (req.url === "http://store/put") return { status: 200 };
      return { status: 201, json: assetResult };
    });
    const p = preparePayload("photo.png", "image/png", new Uint8Array(5000));
    expect(await uploadViaSession("http://srv", session(p), deps())).toEqual(assetResult);
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/api/v1/assets/uploads", "/put", "/api/v1/assets/uploads/u1/complete", "/api/v1/assets/uploads/u1",
      "/api/v1/assets/uploads", "/put", "/api/v1/assets/uploads/u2/complete",
    ]);
  });

  test("a 501 means no presigned uploads", async () => {
    fakeServer(() => ({ status: 501, json: { error: "no" } }));
    const p = preparePayload("photo.png", "image/png", new Uint8Array(5000));
    expect(await uploadViaSession("http://srv", session(p), deps())).toBeNull();
  });
});

describe("versions through a session", () => {
  const upload = () => {
    const { data, ...p } = preparePayload("東京 %20.zip", "application/zip", new Uint8Array(5000), true);
    return { ...p, source: bufferSource(data) };
  };
  const created = { status: 201, json: { version: { id: "u1", version: 2 }, url: "u" } };
  const session = { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, expiresAt: 0 } };

  test("the session is created on the asset, and the answer is the version", async () => {
    const requests = fakeServer((req) => {
      if (req.url.endsWith("/uploads")) return session;
      return req.url === "http://store/put" ? { status: 200 } : created;
    });
    const u = upload();
    expect((await uploadVersionViaSession("http://srv", "a1", u, 0, deps()))?.version.id).toBe("u1");
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual(["/api/v1/assets/a1/uploads", "/put", "/api/v1/assets/uploads/u1/complete"]);
    expect(JSON.parse(new TextDecoder().decode(requests[0].body))).toMatchObject({ filename: "東京 %20.zip", sha256: u.sha256, size: 5000, skipExtraction: true });
  });

  test("waits for the first upload to be verified before it sends any bytes", async () => {
    let verified = false;
    const requests = fakeServer((req) => {
      if (req.method === "GET") { verified = true; return { status: 200, json: { asset: { id: "a1", integrity: "verified" } } }; }
      if (req.url.endsWith("/uploads")) return verified ? session : conflict("upload_under_verification");
      return req.url === "http://store/put" ? { status: 200 } : created;
    });
    await uploadVersionViaSession("http://srv", "a1", upload(), 60_000, deps());
    expect(requests.map((r) => r.method)).toEqual(["POST", "GET", "POST", "PUT", "POST"]);
  });

  test("a 501 means no presigned uploads", async () => {
    fakeServer(() => ({ status: 501, json: { error: "no" } }));
    expect(await uploadVersionViaSession("http://srv", "a1", upload(), 0, deps())).toBeNull();
  });

  test("a 404 that is not this API's means the server has no such route", async () => {
    fakeServer(() => ({ status: 404, headers: { "Content-Type": "text/plain" } }));
    expect(await uploadVersionViaSession("http://srv", "a1", upload(), 0, deps())).toBeNull();
  });

  test.each([400, 401, 403, 404, 409, 413, 422, 429, 500, 503])("both API formats refuse the session with %i", async (status) => {
    for (const json of [{ error: "Refused", code: "denied" }, { detail: "Refused", code: "denied" }]) {
      const requests = fakeServer(() => ({ status, json, headers: { "Content-Type": "text/plain" } }));
      await expect(uploadVersionViaSession("http://srv", "a1", upload(), 0, deps())).rejects.toMatchObject({
        status, code: "denied", message: `Upload session creation failed (${status}): Refused`,
      });
      expect(requests).toHaveLength(1);
    }
  });

  test("only an unrecognized 404 allows direct upload", async () => {
    fakeServer(() => ({ status: 500, json: { message: "Server error" } }));
    await expect(uploadVersionViaSession("http://srv", "a1", upload(), 0, deps())).rejects.toMatchObject({ status: 500 });
    fakeServer(() => ({ status: 404, json: { message: "Route missing" } }));
    expect(await uploadVersionViaSession("http://srv", "a1", upload(), 0, deps())).toBeNull();
  });

  test("the API's own 404 is an error, at creation and at completion: nothing is sent twice", async () => {
    const missing = fakeServer(() => ({ status: 404, json: { error: "Asset not found" } }));
    await expect(uploadVersionViaSession("http://srv", "a1", upload(), 0, deps())).rejects.toThrow(/Asset not found/);
    expect(missing).toHaveLength(1);
    const requests = fakeServer((req) => (req.url.endsWith("/uploads")
      ? { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, expiresAt: 0 } }
      : req.method === "PUT" ? { status: 200 } : { status: 404, json: { error: "Upload session not found" } }));
    await expect(uploadVersionViaSession("http://srv", "a1", upload(), 0, deps())).rejects.toThrow(/Upload session not found/);
    expect(sent(requests)).toHaveLength(3);
  });

  test("too few part URLs for the file: nothing is sent", async () => {
    const size = 100 * 1024 * 1024 + 1;
    const requests = fakeServer(() => ({ status: 201, json: { uploadId: "u1", expiresAt: 0, parts: [{ partNumber: 1, url: "http://store/1" }] } }));
    const large = { ...upload(), originalSize: size, source: { size, read: async () => new Uint8Array(1) } };
    await expect(uploadVersionViaSession("http://srv", "a1", large, 0, deps())).rejects.toThrow(/too few/);
    expect(sent(requests)).toHaveLength(1);
  });
});

describe("large files", () => {
  test("are hashed by streaming and uploaded as is, part by part from disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cli-transfer-"));
    const file = join(dir, "huge.geojson");
    const content = new TextEncoder().encode("y".repeat(3000));
    await writeFile(file, content);
    const requests = fakeServer((req) => (req.url.endsWith("/uploads")
      ? { status: 201, json: { uploadId: "u1", url: "http://store/put", method: "PUT", headers: {}, expiresAt: 0 } }
      : req.url === "http://store/put" ? { status: 200 } : { status: 201, json: assetResult }));
    await withLargeFile(
      { path: file, name: "huge.geojson", contentType: "application/geo+json", size: content.byteLength },
      (u) => uploadViaSession("http://srv", u, deps()),
    );
    const init = JSON.parse(new TextDecoder().decode(requests[0].body));
    // A compressible name, but streamed files are stated identity, never predicted.
    expect(init).toMatchObject({ sha256: sha256(content), contentEncoding: "identity" });
    expect(requests[1].body).toEqual(content);
  });
});

describe("a large file that changes", () => {
  test("is not padded when it shrank after it was hashed", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "cli-transfer-")), "a.bin");
    await writeFile(file, new Uint8Array(1000).fill(7));
    await expect(withLargeFile({ path: file, name: "a.bin", contentType: "x/y", size: 1000 }, async (u) => {
      await truncate(file, 10);
      return u.source.read(0, 1000);
    })).rejects.toThrow(/changed while/);
  });
});

describe("sha256File", () => {
  test("matches an in-memory hash and reports progress", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cli-hash-"));
    const file = join(dir, "f.bin");
    const content = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => i % 251);
    await writeFile(file, content);
    const seen: number[] = [];
    expect(await sha256File(file, (n) => seen.push(n))).toBe(sha256(content));
    expect(seen.at(-1)).toBe(content.byteLength);
    expect(seen.length).toBeGreaterThan(1);
  });
});
