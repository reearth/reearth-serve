import { beforeAll, describe, expect, test, vi } from "vitest";
import { codeOf, S3, s3Fixture, signS3, type S3Fixture, type S3Key, type S3Request } from "../../../adapters/memory/s3-fixture";

const MINUTE = 60_000;
let f: S3Fixture;
let viewer: S3Key;

beforeAll(async () => {
  f = await s3Fixture();
  viewer = await f.keyFor("viewer");
  expect((await f.send("PUT", "/media/a.txt", { body: "hello" })).status).toBe(200);
});

const url = (change: (url: URL) => void) => (request: Request) => {
  const next = new URL(request.url);
  change(next);
  return new Request(next, request);
};
const header = (name: string, value: string | null) => (request: Request) => {
  const headers = new Headers(request.headers);
  if (value === null) headers.delete(name);
  else headers.set(name, value);
  return new Request(request, { headers });
};
const inAuthorization = (from: string | RegExp, to: string | ((match: string) => string)) => (request: Request) =>
  header("Authorization", request.headers.get("Authorization")!.replace(from, to as string))(request);
const get = async (opts: S3Request = {}, path = "/media/a.txt", key = f.key) => codeOf(await f.send("GET", path, opts, key));
const OK = "200";
const MISMATCH = "403 SignatureDoesNotMatch";

describe("a signed request", () => {
  test("reads, in the header and the presigned form", async () => {
    expect(await get()).toBe(OK);
    expect(await get({ presign: 60 })).toBe(OK);
    expect(await get({ presign: 604800 })).toBe(OK);
  });

  test("a presigned URL of another implementation, with its headers in the query, writes", async () => {
    expect((await f.send("PUT", "/media/presigned.txt", { presign: 60, body: "via url" })).status).toBe(200);
    expect(await (await f.send("GET", "/media/presigned.txt")).text()).toBe("via url");
  });

  test.each<[string, S3Request]>([
    ["the path", { change: url((u) => { u.pathname = "/media/b.txt"; }) }],
    ["the bucket", { change: url((u) => { u.pathname = "/other/a.txt"; }) }],
    ["the query", { change: url((u) => { u.searchParams.set("response-content-type", "text/html"); }) }],
    ["a signed header", { headers: { "x-amz-checksum-mode": "ENABLED" }, change: header("x-amz-checksum-mode", "DISABLED") }],
    ["the date", { change: (r) => header("x-amz-date", r.headers.get("x-amz-date")!.replace(/(\d)Z$/, (_, d) => `${d === "0" ? 1 : 0}Z`))(r) }],
    ["the declared payload hash", { change: header("x-amz-content-sha256", "UNSIGNED-PAYLOAD") }],
    ["the signature", { change: inAuthorization(/.$/, (last) => (last === "0" ? "1" : "0")) }],
    ["the method", { change: (r) => new Request(r, { method: "DELETE" }) }],
  ])("%s changed after signing is refused", async (_, opts) => {
    expect(await get(opts)).toBe(MISMATCH);
  });

  test.each<[string, (u: URL) => void, string]>([
    ["the path", (u) => { u.pathname = "/media/b.txt"; }, MISMATCH],
    ["the expiry", (u) => { u.searchParams.set("X-Amz-Expires", "3600"); }, MISMATCH],
    ["an added parameter", (u) => { u.searchParams.set("response-content-type", "text/html"); }, MISMATCH],
    ["an added ACL", (u) => { u.searchParams.set("x-amz-acl", "public-read"); }, MISMATCH],
    ["no Signature", (u) => { u.searchParams.delete("X-Amz-Signature"); }, "400 AuthorizationQueryParametersError"],
    ["no Expires", (u) => { u.searchParams.delete("X-Amz-Expires"); }, "400 AuthorizationQueryParametersError"],
    ["an expiry of zero", (u) => { u.searchParams.set("X-Amz-Expires", "0"); }, "400 AuthorizationQueryParametersError"],
    ["an expiry over a week", (u) => { u.searchParams.set("X-Amz-Expires", "604801"); }, "400 AuthorizationQueryParametersError"],
    ["a second Expires", (u) => { u.searchParams.append("X-Amz-Expires", "60"); }, "400 InvalidArgument"],
    ["a second Expires in another case", (u) => { u.searchParams.append("x-amz-expires", "604800"); }, "400 InvalidArgument"],
    ["a session token", (u) => { u.searchParams.set("X-Amz-Security-Token", "t"); }, "400 InvalidRequest"],
    ["another algorithm", (u) => { u.searchParams.set("X-Amz-Algorithm", "AWS4-ECDSA-P256-SHA256"); }, "400 AuthorizationQueryParametersError"],
  ])("a presigned URL with %s changed is refused", async (_, change, code) => {
    expect(await get({ presign: 60, change: url(change) })).toBe(code);
  });

  test("a presigned URL works from its date to its expiry, give or take the clock skew before it", async () => {
    const now = Date.now();
    expect(await get({ presign: 60, signedAt: now - 30_000 })).toBe(OK);
    expect(await get({ presign: 60, signedAt: now - 2 * MINUTE })).toBe("403 AccessDenied");
    expect(await get({ presign: 60, signedAt: now + 10 * MINUTE })).toBe(OK);
    expect(await get({ presign: 60, signedAt: now + 20 * MINUTE })).toBe("403 AccessDenied");
  });

  test("a signed header form works within 15 minutes of its date", async () => {
    const now = Date.now();
    expect(await get({ signedAt: now - 14 * MINUTE })).toBe(OK);
    expect(await get({ signedAt: now + 14 * MINUTE })).toBe(OK);
    expect(await get({ signedAt: now - 16 * MINUTE })).toBe("403 RequestTimeTooSkewed");
    expect(await get({ signedAt: now + 16 * MINUTE })).toBe("403 RequestTimeTooSkewed");
  });

  test.each<[string, S3Request, string]>([
    ["another region", { region: "us-west-2" }, "400 AuthorizationHeaderMalformed"],
    ["another service", { change: inAuthorization("/s3/", "/sts/") }, "400 AuthorizationHeaderMalformed"],
    ["another terminator", { change: inAuthorization("aws4_request", "aws5_request") }, "400 AuthorizationHeaderMalformed"],
    ["another day in the scope", { change: inAuthorization(/\/\d{8}\//, "/20200101/") }, "400 AuthorizationHeaderMalformed"],
    ["no signed host", { change: inAuthorization("SignedHeaders=host;", "SignedHeaders=") }, "400 AuthorizationHeaderMalformed"],
    ["a header left out of the signature", { change: header("x-amz-acl", "public-read") }, "403 AccessDenied"],
    ["no date", { change: header("x-amz-date", null) }, "400 AuthorizationHeaderMalformed"],
    ["no payload hash", { change: header("x-amz-content-sha256", null) }, "400 InvalidRequest"],
    ["Signature Version 2", { change: header("Authorization", "AWS key:signature") }, "400 InvalidRequest"],
    ["Signature Version 4a", { change: inAuthorization("AWS4-HMAC-SHA256", "AWS4-ECDSA-P256-SHA256") }, "400 InvalidRequest"],
    ["both forms", { change: url((u) => { u.searchParams.set("X-Amz-Signature", "0".repeat(64)); }) }, "400 InvalidArgument"],
    ["a session token", { change: header("x-amz-security-token", "t") }, "400 InvalidRequest"],
    ["neither form", { change: header("Authorization", null) }, "403 AccessDenied"],
    ["a query that does not decode", { change: (r) => new Request(`${r.url}?a=%zz`, r) }, "400 InvalidArgument"],
  ])("with %s is refused", async (_, opts, code) => {
    expect(await get(opts)).toBe(code);
  });

  test("the received Host decides nothing: a request signed for another host is refused", async () => {
    const signed = await signS3(f.key, "GET", "/media/a.txt");
    const elsewhere = await signS3(f.key, "GET", "/media/a.txt", { change: header("Host", "s3.example.test") });
    expect((await f.s3.fetch(new Request("https://attacker.example/media/a.txt", signed))).status).toBe(200);
    expect((await f.s3.fetch(elsewhere)).status).toBe(200);
    const { AwsClient } = await import("aws4fetch");
    const foreign = await new AwsClient({ ...f.key, service: "s3", region: "eu-test-1" }).sign("https://attacker.example/media/a.txt");
    expect(await codeOf(await f.s3.fetch(new Request(`${S3}/media/a.txt`, foreign)))).toBe(MISMATCH);
  });
});

describe("a key that may not", () => {
  test("an unknown, a revoked and a wrong key get one answer", async () => {
    const revoked = await f.keyFor();
    await f.revoke(revoked);
    const bodies = await Promise.all([
      { ...f.key, accessKeyId: "SERVEAAAAAAAAAAAAAAA" }, revoked, { ...f.key, secretAccessKey: "wrong" },
    ].map(async (key) => {
      const res = await f.send("GET", "/media/a.txt", {}, key);
      return [res.status, [...res.headers], await res.text()];
    }));
    expect(bodies[0][0]).toBe(403);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
  });

  test("another bucket, of its project or of none, does not exist for it", async () => {
    const [other, nowhere] = await Promise.all(["/other/a.txt", "/nowhere/a.txt"].map(async (path) => (await f.send("GET", path)).text()));
    expect(other).toContain("NoSuchBucket");
    expect(nowhere).toBe(other);
    expect(await codeOf(await f.send("PUT", "/other/a.txt", { body: "x" }))).toBe("404 NoSuchBucket");
  });

  test("a bucket of another project does not exist for it", async () => {
    await f.deps.projects.save({ id: "p2", name: "Q", createdAt: 0, updatedAt: 0, ownerId: "u2", workspaceId: "ws2" });
    await f.compat.insertBucket({ name: "theirs" as never, projectId: "p2", mount: null, createdAt: 0, defaultObjectAccess: "public", upstream: null });
    const theirs = await f.keyFor("editor", "theirs", "p2");
    expect((await f.send("PUT", "/theirs/a.txt", { body: "x" }, theirs)).status).toBe(200);
    expect(await get({}, "/theirs/a.txt")).toBe("404 NoSuchBucket");
    expect(await get({}, "/media/a.txt", theirs)).toBe("404 NoSuchBucket");
  });

  test.each<[string, string, S3Request]>([
    ["PUT", "/media/v.txt", { body: "x" }],
    ["PUT", "/media/v.txt", { headers: { "x-amz-copy-source": "/media/a.txt" } }],
    ["DELETE", "/media/a.txt", {}],
    ["POST", "/media?delete", { body: "<Delete><Object><Key>a.txt</Key></Object></Delete>" }],
    ["POST", "/media/v.txt?uploads", {}],
    ["PUT", "/media/v.txt?partNumber=1&uploadId=x", { body: "x" }],
    ["POST", "/media/v.txt?uploadId=x", { body: "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>x</ETag></Part></CompleteMultipartUpload>" }],
    ["DELETE", "/media/v.txt?uploadId=x", {}],
  ])("a viewer's %s %s is denied", async (method, path, opts) => {
    expect(await codeOf(await f.send(method, path, opts, viewer))).toBe("403 AccessDenied");
  });

  test("a viewer reads and lists", async () => {
    expect(await get({}, "/media/a.txt", viewer)).toBe(OK);
    expect(await get({}, "/media?list-type=2", viewer)).toBe(OK);
  });

  test("no secret reaches a log or an answer", async () => {
    const logged: string[] = [];
    const spies = (["log", "error", "warn"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...args) => { logged.push(args.join(" ")); }));
    const { find } = f.compat.accessKeys;
    f.compat.accessKeys.find = async (id) => {
      const key = await find.call(f.compat.accessKeys, id);
      return key && { ...key, secret: { ...key.secret, keyRingId: "gone" as never } };
    };
    const res = await f.send("GET", "/media/a.txt");
    f.compat.accessKeys.find = find;
    spies.forEach((s) => s.mockRestore());
    expect(await codeOf(res)).toBe(MISMATCH);
    expect(logged.join()).toContain("compat_secret_unreadable");
    expect(logged.join()).not.toContain(f.key.secretAccessKey);
  });
});

/** A `GET` signed over one header more than usual, which the caller then sends as it likes. */
async function signedOver(name: string, value: string) {
  const { createHash, createHmac } = await import("node:crypto");
  const at = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const empty = createHash("sha256").digest("hex");
  const scope = `${at.slice(0, 8)}/eu-test-1/s3/aws4_request`;
  const signed = { host: "s3.example.test", "x-amz-content-sha256": empty, "x-amz-date": at, [name]: value };
  const lines = Object.entries(signed).sort(([a], [b]) => (a < b ? -1 : 1));
  const names = lines.map(([n]) => n).join(";");
  const canonical = `GET\n/media/a.txt\n\n${lines.map(([n, v]) => `${n}:${v}\n`).join("")}\n${names}\n${empty}`;
  const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest();
  const signing = scope.split("/").reduce<string | Buffer>(hmac, `AWS4${f.key.secretAccessKey}`);
  const signature = hmac(signing, `AWS4-HMAC-SHA256\n${at}\n${scope}\n${createHash("sha256").update(canonical).digest("hex")}`).toString("hex");
  const headers = {
    "x-amz-date": at, "x-amz-content-sha256": empty,
    Authorization: `AWS4-HMAC-SHA256 Credential=${f.key.accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
  };
  return (sent: Record<string, string>, cf?: object) => f.s3.fetch(Object.assign(new Request(`${S3}/media/a.txt`, { headers: { ...headers, ...sent } }), { cf }));
}

test("Accept-Encoding rewritten at the edge does not break a signature over what the client sent", async () => {
  const send = await signedOver("accept-encoding", "identity");
  expect((await send({ "Accept-Encoding": "gzip, br" }, { clientAcceptEncoding: "identity" })).status).toBe(200);
  expect((await send({ "Accept-Encoding": "gzip, br" })).status).toBe(403);
});

test("a signed length of 0 that a runtime dropped from a request without a body still verifies, and no other length does", async () => {
  const zero = await signedOver("content-length", "0");
  expect((await zero({})).status).toBe(200);
  expect((await zero({ "Content-Length": "5" })).status).toBe(403);
  expect((await (await signedOver("content-length", "5"))({})).status).toBe(403);
});
