import type http from "node:http";
import { AwsV4Signer } from "aws4fetch";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RunGrantCodec, type RunGrant } from "../../core/container/grant";
import type { Job } from "../../core/job/model";
import { errorXml, fakeStore, SECRET, type FakeStore } from "../s3/fake-store";
import { ObjectGateway } from "./gateway";
import { RunQuotas } from "./quota";
import { RunLookup } from "./runs";
import { signedHeaders, type RawRequest, type SigningOptions } from "./signer";

const NOW = Date.now();
const HOST = "serve.internal:8788";
const FILES = "/internal/object-store/files";
const codec = new RunGrantCodec("shared-secret");
const grant: RunGrant = { kind: "extract", jobId: "a1", assetId: "a1", sourceKey: "assets/a1/data.zip", expiresAt: Math.floor(NOW / 1000) + 3600 };
const thumbnail: RunGrant = { kind: "thumbnail", assetId: "a1", sourceKey: "assets/a1/photo.png", expiresAt: grant.expiresAt };

type Stored = { body: Buffer; type?: string; encoding?: string };
let objects: Map<string, Stored>;
let uploads: Map<string, { path: string; type?: string; encoding?: string; parts: Map<number, Buffer> }>;
let store: FakeStore;
let job: Job | null;
let now: number;
let failing: boolean;

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Enough of S3 for the calls the gateway repeats. */
function respond(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url ?? "", "http://store");
  const uploadId = url.searchParams.get("uploadId");
  const chunks: Buffer[] = [];
  req.on("error", () => {});
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    if (failing) return res.writeHead(500).end(errorXml("InternalError"));
    const body = Buffer.concat(chunks);
    const described = { type: req.headers["content-type"], encoding: req.headers["content-encoding"], originalSize: req.headers["x-amz-meta-original-size"] };
    if (url.searchParams.has("uploads")) {
      uploads.set("up/1", { path: url.pathname, ...described, parts: new Map() });
      return res.end("<InitiateMultipartUploadResult><UploadId>up/1</UploadId></InitiateMultipartUploadResult>");
    }
    if (uploadId) {
      const upload = uploads.get(uploadId);
      if (!upload || upload.path !== url.pathname) return res.writeHead(404).end(errorXml("NoSuchUpload"));
      if (req.method === "PUT") {
        upload.parts.set(Number(url.searchParams.get("partNumber")), body);
        return res.setHeader("ETag", '"part"').end();
      }
      uploads.delete(uploadId);
      if (req.method === "DELETE") return res.writeHead(204).end();
      objects.set(upload.path, { ...upload, body: Buffer.concat([...upload.parts.values()]) });
      return res.end("<CompleteMultipartUploadResult/>");
    }
    if (req.method === "PUT") {
      objects.set(url.pathname, { body, ...described });
      return res.setHeader("ETag", '"put"').end();
    }
    const object = objects.get(url.pathname);
    if (req.method === "DELETE") return objects.delete(url.pathname), res.writeHead(204).end();
    if (!object) return res.writeHead(404).end(req.method === "HEAD" ? undefined : errorXml("NoSuchKey"));
    res.setHeader("ETag", '"stored"').setHeader("Content-Type", object.type ?? "application/zip");
    if (object.encoding) res.setHeader("Content-Encoding", object.encoding);
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (!range) return res.setHeader("Content-Length", object.body.length).end(req.method === "HEAD" ? undefined : object.body);
    const [offset, last] = [Number(range[1]), Math.min(Number(range[2]), object.body.length - 1)];
    if (offset > last) return res.writeHead(416).end(errorXml("InvalidRange"));
    res.writeHead(206, { "Content-Length": last - offset + 1, "Content-Range": `bytes ${offset}-${last}/${object.body.length}` });
    res.end(object.body.subarray(offset, last + 1));
  });
}

beforeEach(async () => {
  objects = new Map([["/bkt/assets/a1/data.zip", { body: Buffer.from("0123456789") }]]);
  uploads = new Map();
  store = await fakeStore(respond);
  job = { id: "a1", assetId: "a1", type: "archive-extraction", status: "running", createdAt: NOW, updatedAt: NOW };
  now = NOW;
  failing = false;
});
afterEach(() => vi.restoreAllMocks());

function gateway(options: { overTls?: boolean } = {}): ObjectGateway {
  const runs = new RunLookup({
    jobs: { find: async (id: string) => (job?.id === id ? job : null) },
    metadata: { find: async (id: string) => (id === "a1" ? { id } : null) },
    versions: { find: async () => null },
  } as unknown as ConstructorParameters<typeof RunLookup>[0]);
  return new ObjectGateway({ client: store.client, grants: codec, runs, secret: "shared-secret", overTls: options.overTls ?? false, now: () => now });
}

type CallOptions = SigningOptions & { as?: RunGrant; to?: ObjectGateway; sentTarget?: string; sentBody?: string; drop?: string };

async function call(request: RawRequest, options: CallOptions = {}): Promise<Response> {
  const headers = signedHeaders(await codec.s3KeyPair(options.as ?? grant), request, HOST, { now, ...options });
  if (options.drop) delete headers[options.drop];
  const text = options.sentBody ?? request.body;
  // A string would bring a Content-Type of its own.
  const body = text === undefined ? undefined : Buffer.from(text);
  return (options.to ?? gateway()).handle(
    new Request(`http://${HOST}/`, { method: request.method, headers, body }),
    options.sentTarget ?? request.target,
  );
}

async function expectRefused(response: Response, status: number, code: string): Promise<void> {
  expect([response.status, /<Code>(.*?)<\/Code>/.exec(await response.text())?.[1]]).toEqual([status, code]);
  expect(store.requests).toEqual([]);
}

const file = (name: string) => `${FILES}/assets/a1/files/${name}`;
const stored = (name: string) => objects.get(`/bkt/assets/a1/files/${name}`);

describe("the calls the containers make", () => {
  test("reads the source, whole and in part", async () => {
    const whole = await call({ method: "GET", target: `${FILES}/assets/a1/data.zip?x-id=GetObject` });
    expect([whole.status, whole.headers.get("Content-Length"), await whole.text()]).toEqual([200, "10", "0123456789"]);
    const part = await call({ method: "GET", target: `${FILES}/assets/a1/data.zip`, headers: { range: "bytes=2-4" } });
    expect([part.status, part.headers.get("Content-Range"), await part.text()]).toEqual([206, "bytes 2-4/10", "234"]);
    const head = await call({ method: "HEAD", target: `${FILES}/assets/a1/data.zip` });
    expect([head.status, head.headers.get("Content-Length")]).toEqual([200, "10"]);
  });

  test("a range past the end is 416, and a missing object 404", async () => {
    expect((await call({ method: "GET", target: `${FILES}/assets/a1/data.zip`, headers: { range: "bytes=10-20" } })).status).toBe(416);
    const missing = await call({ method: "GET", target: file("none") });
    expect([missing.status, await missing.text()]).toEqual([404, expect.stringContaining("NoSuchKey")]);
    const head = await call({ method: "HEAD", target: file("none") });
    expect([head.status, await head.text()]).toEqual([404, ""]);
  });

  test("writes a file with its type, encoding and original size, and deletes it", async () => {
    const put = await call({
      method: "PUT", target: `${file("a%20b%25%2B.json")}?x-id=PutObject`, body: "zipped",
      headers: { "content-type": "application/json", "content-encoding": "gzip", "x-amz-meta-original-size": "123" },
    });
    expect([put.status, put.headers.get("ETag")]).toEqual([200, '"put"']);
    expect(stored("a%20b%25%2B.json")).toEqual({ body: Buffer.from("zipped"), type: "application/json", encoding: "gzip", originalSize: "123" });
    expect((await call({ method: "DELETE", target: file("a%20b%25%2B.json") })).status).toBe(204);
    expect(stored("a%20b%25%2B.json")).toBeUndefined();
  });

  test("writes an empty file", async () => {
    expect((await call({ method: "PUT", target: file("empty"), body: "" })).status).toBe(200);
    expect(stored("empty")?.body.length).toBe(0);
  });

  test("uploads in parts", async () => {
    const target = file("big.bin");
    const created = await (await call({ method: "POST", target: `${target}?uploads=`, headers: { "content-type": "text/css", "content-encoding": "gzip", "x-amz-meta-original-size": "456" } })).text();
    const id = /<UploadId>(.*?)<\/UploadId>/.exec(created)?.[1];
    for (const [n, body] of [[1, "first,"], [2, "second"]] as const) {
      const part = await call({ method: "PUT", target: `${target}?partNumber=${n}&uploadId=${id}&x-id=UploadPart`, body });
      expect(part.headers.get("ETag")).toBe('"part"');
    }
    const parts = [1, 2].map((n) => `<Part><ETag>&#34;part&#34;</ETag><PartNumber>${n}</PartNumber></Part>`).join("");
    const body = `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts}</CompleteMultipartUpload>`;
    expect((await call({ method: "POST", target: `${target}?uploadId=${id}`, body })).status).toBe(200);
    expect(stored("big.bin")).toMatchObject({ body: Buffer.from("first,second"), type: "text/css", encoding: "gzip", originalSize: "456" });
  });

  test("accepts another implementation of the signature", async () => {
    const { headers } = await new AwsV4Signer({
      ...(await codec.s3KeyPair(grant)), method: "GET", url: `http://${HOST}${FILES}/assets/a1/data.zip?x-id=GetObject`,
      service: "s3", region: "auto", allHeaders: true, headers: { "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
    }).sign();
    headers.set("host", HOST);
    expect((await gateway().handle(new Request("http://x/", { headers }), `${FILES}/assets/a1/data.zip?x-id=GetObject`)).status).toBe(200);
  });

  test("nothing sent to a container names the store's bucket or key", async () => {
    const response = await call({ method: "GET", target: `${FILES}/assets/a1/data.zip` });
    expect(JSON.stringify([...response.headers])).not.toMatch(new RegExp(`bkt|${SECRET}`));
  });
});

describe("a request outside the grant never reaches the store", () => {
  test.each<[string, RawRequest]>([
    ["another asset", { method: "GET", target: `${FILES}/assets/a2/data.zip` }],
    ["a version of the asset", { method: "PUT", target: `${FILES}/assets/a1/v/v1/files/x`, body: "x" }],
    ["writing the source", { method: "PUT", target: `${FILES}/assets/a1/data.zip`, body: "x" }],
    ["deleting the source", { method: "DELETE", target: `${FILES}/assets/a1/data.zip` }],
    ["listing the bucket", { method: "GET", target: `${FILES}?list-type=2` }],
    ["another bucket", { method: "GET", target: "/internal/object-store/bkt/assets/a1/data.zip" }],
    ["reading an ACL", { method: "GET", target: `${file("x")}?acl=` }],
    ["deleting many", { method: "POST", target: `${FILES}/?delete=`, body: "<Delete/>" }],
    ["an unknown parameter", { method: "GET", target: `${file("x")}?versionId=1` }],
    ["the wrong operation name", { method: "GET", target: `${file("x")}?x-id=PutObject` }],
    ["another method", { method: "PATCH", target: file("x"), body: "x" }],
    ["a copy", { method: "PUT", target: file("x"), body: "", headers: { "x-amz-copy-source": "/bkt/assets/a2/data.zip" } }],
    ["an ACL header", { method: "PUT", target: file("x"), body: "x", headers: { "x-amz-acl": "public-read" } }],
    ["other metadata", { method: "PUT", target: file("x"), body: "x", headers: { "x-amz-meta-other": "x" } }],
    ["a session token", { method: "GET", target: file("x"), headers: { "x-amz-security-token": "t" } }],
    ["a chunked encoding", { method: "PUT", target: file("x"), body: "x", headers: { "content-encoding": "aws-chunked" } }],
    ["a signed header it does not know", { method: "PUT", target: file("x"), body: "x", headers: { "if-none-match": "*" } }],
  ])("%s", async (_, request) => {
    await expectRefused(await call(request), 403, "AccessDenied");
  });

  test.each([
    "../../../", "../../a2/data.zip", "%2e%2e/%2e%2e/a2/data.zip", "..%2f..%2fa2", "x%2Fy", "%252e%252e/x", "%25252e%25252E/x", "x/./y",
    "%252e%252e%252f%252e%252e%252fa2", "a b", "a+b", "%7e", "%zz", "%ff", "%00", "%2500",
  ])("a path that can be read in two ways: %s", async (name) => {
    await expectRefused(await call({ method: "GET", target: file(name) }), 400, "InvalidRequest");
  });

  test("a thumbnail run writes only thumbnails", async () => {
    const thumbs = `${FILES}/assets/a1/_thumbs/xs.webp`;
    await expectRefused(await call({ method: "PUT", target: file("x"), body: "x" }, { as: thumbnail }), 403, "AccessDenied");
    await expectRefused(await call({ method: "GET", target: thumbs }, { as: thumbnail }), 403, "AccessDenied");
    expect((await call({ method: "PUT", target: thumbs, body: "x" }, { as: thumbnail })).status).toBe(200);
  });

  test("an upload ID of another key, or one that was made up", async () => {
    const created = await (await call({ method: "POST", target: `${file("one")}?uploads=` })).text();
    const id = /<UploadId>(.*?)<\/UploadId>/.exec(created)?.[1];
    store.requests.length = 0;
    for (const uploadId of [id, "up1", "", `${Buffer.from("up/1").toString("base64url")}.`]) {
      await expectRefused(await call({ method: "PUT", target: `${file("two")}?partNumber=1&uploadId=${uploadId}`, body: "x" }), 404, "NoSuchUpload");
      await expectRefused(await call({ method: "DELETE", target: `${file("two")}?uploadId=${uploadId}` }), 404, "NoSuchUpload");
    }
  });
});

describe("the signature covers what the gateway acts on", () => {
  const read: RawRequest = { method: "GET", target: `${FILES}/assets/a1/data.zip` };

  test("another key, query, header or method than the signed one", async () => {
    await expectRefused(await call({ ...read, target: file("x") }, { sentTarget: read.target }), 403, "SignatureDoesNotMatch");
    await expectRefused(await call({ method: "DELETE", target: file("x") }, { sentTarget: `${file("x")}?uploadId=1` }), 403, "SignatureDoesNotMatch");
    await expectRefused(await call(read, { unsigned: { range: "bytes=0-1" } }), 403, "AccessDenied");
    await expectRefused(await call({ method: "PUT", target: file("x"), body: "x" }, { unsigned: { "content-type": "text/html" } }), 403, "AccessDenied");
    await expectRefused(await call(read, { unsigned: { "x-amz-acl": "public-read" } }), 403, "AccessDenied");
    await expectRefused(await call(read, { unsigned: { host: "other" } }), 403, "SignatureDoesNotMatch");
  });

  test("a grant changed after it was signed", async () => {
    const pair = await codec.s3KeyPair(grant);
    const { accessKeyId } = await codec.s3KeyPair({ ...grant, assetId: "a2", sourceKey: "assets/a2/data.zip" });
    const headers = signedHeaders({ ...pair, accessKeyId }, { ...read, target: `${FILES}/assets/a2/data.zip` }, HOST);
    await expectRefused(await gateway().handle(new Request("http://x/", { headers }), `${FILES}/assets/a2/data.zip`), 403, "SignatureDoesNotMatch");
  });

  test("no signature, one in the URL, another region, or a key that is no grant", async () => {
    await expectRefused(await call(read, { drop: "authorization" }), 403, "AccessDenied");
    await expectRefused(await call({ ...read, target: `${read.target}?X-Amz-Signature=00` }, { drop: "authorization" }), 403, "AccessDenied");
    await expectRefused(await call(read, { region: "us-east-1" }), 403, "AccessDenied");
    const headers = signedHeaders({ accessKeyId: "test-key-id", secretAccessKey: SECRET }, read, HOST);
    await expectRefused(await gateway().handle(new Request("http://x/", { headers }), read.target), 403, "InvalidAccessKeyId");
  });

  test("a body other than the signed one is not stored", async () => {
    const response = await call({ method: "PUT", target: file("x"), body: "good" }, { sentBody: "evil" });
    expect([response.status, await response.text()]).toEqual([400, expect.stringContaining("XAmzContentSHA256Mismatch")]);
    expect(stored("x")).toBeUndefined();
  });

  test.each(["short", "a body that is too long"])("a body of another length than declared is not stored: %s", async (sentBody) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call({ method: "PUT", target: file("x"), body: "ten bytes!" }, { sentBody })).status).toBeGreaterThanOrEqual(400);
    expect(stored("x")).toBeUndefined();
  });

  test("an unsigned body is accepted only where containers use TLS, and with a signed length", async () => {
    const put: RawRequest = { method: "PUT", target: file("x"), body: "x" };
    const unsigned = { payloadHash: "UNSIGNED-PAYLOAD" };
    await expectRefused(await call(put, unsigned), 403, "AccessDenied");
    await expectRefused(await call(put, { ...unsigned, unsigned: { "x-forwarded-proto": "https" } }), 403, "AccessDenied");
    const to = gateway({ overTls: true });
    await expectRefused(await call({ ...put, body: undefined }, { ...unsigned, to, unsigned: { "content-length": "1" }, sentBody: "x" }), 403, "AccessDenied");
    await expectRefused(await call(put, { payloadHash: "STREAMING-UNSIGNED-PAYLOAD-TRAILER", to }), 403, "AccessDenied");
    expect((await call(put, { ...unsigned, to })).status).toBe(200);
    expect(stored("x")?.body.toString()).toBe("x");
  });

  test("a body without a length", async () => {
    await expectRefused(await call({ method: "PUT", target: file("x"), body: "x" }, { unsigned: { "transfer-encoding": "chunked" } }), 411, "MissingContentLength");
  });
});

test("a source outside the asset's prefix can be read, and only read", async () => {
  objects.set("/bkt/blobs/ab/cd", { body: Buffer.from("shared bytes") });
  const as: RunGrant = { ...grant, sourceKey: "blobs/ab/cd" };
  const target = `${FILES}/blobs/ab/cd`;
  await expectRefused(await call({ method: "PUT", target, body: "forged" }, { as }), 403, "AccessDenied");
  await expectRefused(await call({ method: "DELETE", target }, { as }), 403, "AccessDenied");
  await expectRefused(await call({ method: "GET", target }), 403, "AccessDenied");
  expect(await (await call({ method: "GET", target }, { as })).text()).toBe("shared bytes");
});

test("a hash the container supplies does not reach the store", async () => {
  await expectRefused(
    await call({ method: "PUT", target: `${FILES}/assets/a1/files/x`, body: "x", headers: { "x-amz-checksum-sha256": "AAAA" } }), 403, "AccessDenied",
  );
  await call({ method: "PUT", target: `${FILES}/assets/a1/files/x`, body: "x" });
  const sent = store.requests.filter(({ method }) => method === "PUT");
  expect(sent).toHaveLength(1);
  expect(Object.keys(sent[0].headers).filter((name) => name.startsWith("x-amz-checksum"))).toEqual([]);
});

describe("time", () => {
  const read: RawRequest = { method: "GET", target: `${FILES}/assets/a1/data.zip` };

  test("a request far from the server's clock, or after the grant ended", async () => {
    await expectRefused(await call(read, { now: NOW - 6 * 60_000 }), 403, "RequestTimeTooSkewed");
    await expectRefused(await call(read, { now: NOW + 6 * 60_000 }), 403, "RequestTimeTooSkewed");
    now = grant.expiresAt * 1000;
    await expectRefused(await call(read), 403, "ExpiredToken");
  });

  test("a job that is unknown, of another kind, or that belongs to another asset or version", async () => {
    job = null;
    await expectRefused(await call(read), 403, "AccessDenied");
    job = { id: "a1", assetId: "a2", type: "archive-extraction", status: "running", createdAt: NOW, updatedAt: NOW };
    await expectRefused(await call(read), 403, "AccessDenied");
    job = { id: "a1", assetId: "a1", type: "integrity-verification", status: "running", createdAt: NOW, updatedAt: NOW };
    await expectRefused(await call(read), 403, "AccessDenied");
    job = { id: "a1", assetId: "a1", versionId: "v1", type: "archive-extraction", status: "running", createdAt: NOW, updatedAt: NOW };
    await expectRefused(await call(read), 403, "AccessDenied");
  });

  test.each(["completed", "failed"] as const)("a %s job keeps its grant for two minutes", async (status) => {
    job = { ...job!, status, completedAt: NOW };
    const to = gateway();
    now = NOW + 2 * 60_000 - 1;
    expect((await call(read, { to })).status).toBe(200);
    store.requests.length = 0;
    now += 1;
    await expectRefused(await call(read, { to }), 403, "AccessDenied");
  });

  test("a job that ends is noticed within ten seconds of its grace", async () => {
    const to = gateway();
    expect((await call(read, { to })).status).toBe(200);
    job = { ...job!, status: "failed", completedAt: NOW - 5 * 60_000 };
    now = NOW + 10_000;
    store.requests.length = 0;
    await expectRefused(await call(read, { to }), 403, "AccessDenied");
  });
});

describe("how much one run may store", () => {
  const thumb = (size: string) => `${FILES}/assets/a1/_thumbs/${size}.webp`;
  const refused = async (response: Response) => [response.status, /<Code>(.*?)<\/Code>/.exec(await response.text())?.[1]];
  /** The size of the body is only declared: the refusal has to come before a byte of it is read. */
  const large = (target: string, size: number, options: CallOptions) =>
    call({ method: "PUT", target, body: "x", headers: { "content-length": String(size) } }, { sentBody: "x", ...options });

  test("a thumbnail run writes the four sizes, and nothing else", async () => {
    const to = gateway();
    for (const size of ["xs", "sm", "md", "lg"]) {
      expect((await call({ method: "PUT", target: thumb(size), body: "x" }, { as: thumbnail, to })).status).toBe(200);
    }
    store.requests.length = 0;
    for (const target of [thumb("xl"), thumb("xs/a"), `${FILES}/assets/a1/_thumbs/page.html`]) {
      await expectRefused(await call({ method: "PUT", target, body: "x" }, { as: thumbnail, to }), 403, "AccessDenied");
    }
  });

  test("a thumbnail run stops at 16 writes and 64 MiB", async () => {
    const to = gateway();
    for (let i = 0; i < 16; i++) expect((await call({ method: "PUT", target: thumb("xs"), body: "x" }, { as: thumbnail, to })).status).toBe(200);
    expect(await refused(await call({ method: "PUT", target: thumb("xs"), body: "x" }, { as: thumbnail, to }))).toEqual([403, "QuotaExceeded"]);
    expect(await refused(await large(thumb("xs"), 64 * MIB + 1, { as: thumbnail, to: gateway() }))).toEqual([403, "QuotaExceeded"]);
  });

  test("an extraction stops at what its archive may expand to, over all its parts", async () => {
    const put = (runs: number) => {
      const quotas = new RunQuotas(async () => 20 * MIB, () => now);
      return Promise.all(Array.from({ length: runs }, () => quotas.reserve(grant, 4 * GIB)));
    };
    // 2 * max(1 GiB, 100 * 20 MiB) + 16 GiB is a little less than 20 GiB.
    await expect(put(4)).resolves.toHaveLength(4);
    await expect(put(5)).rejects.toMatchObject({ status: 403, code: "QuotaExceeded" });
  });

  test("what a failed upload had reserved is free again", async () => {
    const quotas = new RunQuotas(async () => 0, () => now);
    const release = await quotas.reserve(grant, 18 * GIB);
    await expect(quotas.reserve(grant, 1)).rejects.toThrow();
    release();
    await quotas.reserve(grant, 18 * GIB);
  });

  test("the runs of one job share a limit, until the grant of the last one has ended", async () => {
    const quotas = new RunQuotas(async () => 0, () => now);
    const later = { ...grant, expiresAt: grant.expiresAt + 3600 };
    await quotas.reserve(grant, 18 * GIB);
    await expect(quotas.reserve(later, 1)).rejects.toMatchObject({ code: "QuotaExceeded" });
    now = grant.expiresAt * 1000;
    await quotas.reserve({ ...later, jobId: "another" }, 18 * GIB);
    await expect(quotas.reserve(later, 1)).rejects.toMatchObject({ code: "QuotaExceeded" });
    now = later.expiresAt * 1000;
    await quotas.reserve({ ...later, expiresAt: later.expiresAt + 3600 }, 18 * GIB);
  });

  test("each thumbnail run has its own share", async () => {
    const quotas = new RunQuotas(async () => 0, () => now);
    await quotas.reserve(thumbnail, 64 * MIB);
    await quotas.reserve({ ...thumbnail, expiresAt: thumbnail.expiresAt + 1 }, 64 * MIB);
  });

  test("an upload that the store refuses gives its share back", async () => {
    const to = gateway();
    const half = "x".repeat(33 * MIB);
    const send = () => call({ method: "PUT", target: thumb("lg"), body: half }, { as: thumbnail, to });
    failing = true;
    expect((await send()).status).toBe(503);
    failing = false;
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(403);
  });

  test("a size that could not be read is asked for again", async () => {
    const sizeOf = vi.fn().mockRejectedValueOnce(new Error("the store is away")).mockResolvedValue(0);
    const quotas = new RunQuotas(sizeOf, () => now);
    await expect(quotas.reserve(grant, 1)).rejects.toThrow("the store is away");
    await quotas.reserve(grant, 1);
    await quotas.reserve(grant, 1);
    expect(sizeOf).toHaveBeenCalledTimes(2);
  });

  test("an empty part counts as a write", async () => {
    const quotas = new RunQuotas(async () => 0, () => now);
    for (let i = 0; i < 16; i++) await quotas.reserve(thumbnail, 0);
    await expect(quotas.reserve(thumbnail, 0)).rejects.toMatchObject({ code: "QuotaExceeded" });
  });
});

describe("a run whose job Serve started again", () => {
  const start = Math.floor(NOW / 1000) + 3600 - 25 * 3600;
  const later = { ...grant, expiresAt: grant.expiresAt + 60 };
  const put = (as: RunGrant, to: ObjectGateway) => call({ method: "PUT", target: file("a"), body: "x" }, { as, to });

  test("cannot write once the later run has reported", async () => {
    job = { ...job!, lastRun: { startedAt: start + 60 } };
    const to = gateway();
    expect((await put(later, to)).status).toBe(200);
    store.requests.length = 0;
    await expectRefused(await put(grant, to), 403, "AccessDenied");
  });

  test.each([
    ["its run", () => { job = { ...job!, status: "failed", completedAt: NOW }; now = NOW + 3 * 60_000; }],
    ["its grant", () => { now = grant.expiresAt * 1000; }],
  ])("stores nothing of an upload that is still open when %s has ended", async (_, end) => {
    let finish!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("hal"));
        finish = () => { controller.enqueue(Buffer.from("f")); controller.close(); };
      },
    });
    const request = { method: "PUT", target: file("slow"), body: "half" };
    const headers = signedHeaders(await codec.s3KeyPair(grant), request, HOST, { now });
    const answer = gateway().handle(new Request(`http://${HOST}/`, { method: "PUT", headers, body, duplex: "half" } as RequestInit), request.target);
    await vi.waitFor(() => expect(body.locked).toBe(true));
    end();
    finish();
    expect((await answer).status).toBe(403);
    expect(stored("slow")).toBeUndefined();
  });

  test("does not complete an upload in parts when the list of parts arrives after the end", async () => {
    const to = gateway();
    const target = file("big.bin");
    const created = await (await call({ method: "POST", target: `${target}?uploads=` }, { to })).text();
    const id = /<UploadId>(.*?)<\/UploadId>/.exec(created)?.[1];
    await call({ method: "PUT", target: `${target}?partNumber=1&uploadId=${id}`, body: "all" }, { to });
    const text = "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&#34;part&#34;</ETag></Part></CompleteMultipartUpload>";
    const request = { method: "POST", target: `${target}?uploadId=${id}`, body: text };
    let finish!: () => void;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => { finish = () => { controller.enqueue(Buffer.from(text)); controller.close(); }; } });
    const headers = signedHeaders(await codec.s3KeyPair(grant), request, HOST, { now });
    const answer = to.handle(new Request(`http://${HOST}/`, { method: "POST", headers, body, duplex: "half" } as RequestInit), request.target);
    await vi.waitFor(() => expect(body.locked).toBe(true));
    job = { ...job!, status: "failed", completedAt: NOW };
    now = NOW + 3 * 60_000;
    finish();
    expect((await answer).status).toBe(403);
    expect(stored("big.bin")).toBeUndefined();
  });

  test("cannot write after the grace of the end that it reported", async () => {
    job = { ...job!, status: "pending", lastRun: { startedAt: start, endedAt: NOW - 2 * 60_000 } };
    const to = gateway();
    expect((await put(later, to)).status).toBe(200);
    store.requests.length = 0;
    await expectRefused(await put(grant, to), 403, "AccessDenied");
  });
});

test("a failure of the store is reported without its details", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  store = await fakeStore((_, res) => res.writeHead(403).end(errorXml("AccessDenied")));
  const refused = await call({ method: "GET", target: `${FILES}/assets/a1/data.zip` });
  expect(refused.status).toBe(502);
  store = await fakeStore((_, res) => res.writeHead(500).end(errorXml("InternalError")));
  expect((await call({ method: "GET", target: `${FILES}/assets/a1/data.zip` })).status).toBe(503);
  expect(JSON.stringify(logged.mock.calls)).not.toContain("data.zip");
});
