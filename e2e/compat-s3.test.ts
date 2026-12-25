import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { AwsClient } from "aws4fetch";
import { BASE } from "./helpers";
import { api, issuedKeyFile, onHost } from "./compat-helpers";

const run = promisify(execFile);
const S3_HOST = process.env.E2E_COMPAT_S3_HOST;
const installed = (command: string, arg: string) => run(command, [arg]).then(() => true, () => false);
const [GO, AWS] = await Promise.all([installed("go", "version"), installed("aws", "--version")]);

if (S3_HOST && !GO) console.warn("compat-s3: `go` is not on PATH, so the Go client scenarios are skipped.");
if (S3_HOST && !AWS) console.warn("compat-s3: `aws` is not on PATH, so the AWS CLI scenario is skipped.");

type AccessKey = { accessKeyId: string; secretAccessKey: string; endpoint: string; region: string; bucket: string };

async function issuedAccessKey(role: "viewer" | "editor" = "editor") {
  const { admin, bucket, projectId } = await issuedKeyFile();
  const issue = async (as: "viewer" | "editor"): Promise<AccessKey> => {
    const res = await api(admin, "POST", `/projects/${projectId}/compat/credentials`, { bucket, role: as, protocol: "s3" });
    expect(res.status).toBe(201);
    return await res.json() as AccessKey;
  };
  return { admin, bucket, projectId, issue, key: await issue(role) };
}

async function signed(key: AccessKey, method: string, path: string, body?: string) {
  const request = await new AwsClient({ ...key, service: "s3" }).sign(`${key.endpoint}${path}`, {
    method, body, headers: { "x-amz-content-sha256": createHash("sha256").update(body ?? "").digest("hex") },
  });
  const headers = Object.fromEntries(request.headers);
  if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
  return onHost(S3_HOST!, path, headers, method, body);
}

describe.runIf(S3_HOST)("S3 API", () => {
  test("an object is written and read, and its key stops at the revocation", async () => {
    const { admin, bucket, key, projectId } = await issuedAccessKey();
    const path = `/${bucket}/a.txt`;
    expect((await signed(key, "PUT", path, "hello")).status).toBe(200);
    const read = await signed(key, "GET", path);
    expect([read.status, read.body, read.headers.etag]).toEqual([200, "hello", '"5d41402abc4b2a76b9719d911017c592"']);

    const revoked = await api(admin, "DELETE", `/projects/${projectId}/compat/credentials/${key.accessKeyId}`);
    expect(revoked.status).toBe(204);
    const refused = await signed(key, "GET", path);
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("<Code>SignatureDoesNotMatch</Code>");
  });

  test("an anonymous request is 403, and a virtual-hosted-style one 501", async () => {
    const { bucket } = await issuedAccessKey();
    expect((await onHost(S3_HOST!, `/${bucket}/a.txt`, {})).status).toBe(403);
    const virtual = await onHost(`${bucket}.${S3_HOST}`, "/a.txt", {});
    expect(virtual.status).toBe(501);
    expect(virtual.body).toContain("<Code>NotImplemented</Code>");
  });

  test("a new object is not public until its write says so", async () => {
    const { admin, bucket, key, projectId } = await issuedAccessKey();
    expect((await signed(key, "PUT", `/${bucket}/private.txt`, "x")).status).toBe(200);
    const listed = await api(admin, "GET", `/assets?projectId=${projectId}`);
    const [asset] = (await listed.json() as { assets: { id: string; filename: string }[] }).assets;
    expect((await fetch(`${BASE}/files/${asset.id}/${asset.filename}`)).status).toBe(401);
  });
});

describe.runIf(S3_HOST && GO)("AWS SDK for Go and Go CDK (e2e/compat-s3)", () => {
  let dir: string;
  let binary: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "compat-s3-"));
    binary = join(dir, "compat-s3");
    await run("go", ["-C", "e2e/compat-s3", "build", "-p", "2", "-o", binary, "."]);
  }, 600_000);

  afterAll(() => rm(dir, { recursive: true, force: true }));

  async function scenario(name: string, key: AccessKey, more: Record<string, string> = {}): Promise<string[]> {
    const { stdout } = await run(binary, [name], {
      env: {
        E2E_ENDPOINT: BASE, E2E_S3_ENDPOINT: key.endpoint, E2E_S3_REGION: key.region, E2E_S3_BUCKET: key.bucket,
        E2E_S3_KEY_ID: key.accessKeyId, E2E_S3_SECRET: key.secretAccessKey, ...more,
      },
    });
    return stdout.trim().split("\n");
  }

  test("objects: put, get, head, range, conditional create, copy, paged list and batch delete", async () => {
    const { key } = await issuedAccessKey();
    expect(await scenario("objects", key)).toEqual([
      "put and get: bytes match, ETag is their MD5",
      "head: size, type, metadata and ETag match",
      "range: S3 of bytes 7-8/16",
      "create over an existing key: PreconditionFailed",
      "missing key: NoSuchKey",
      "copy: bytes match",
      "list: 5 keys in 3 pages",
      "folders: copies/ dir/ page/",
      "delete objects: 7 deleted, 0 errors, 0 left",
    ]);
  }, 180_000);

  test("multipart: the upload manager, parts out of order, a copied part, a repeated complete and an abort", async () => {
    const { key } = await issuedAccessKey();
    expect(await scenario("multipart", key)).toEqual([
      "manager: 3 parts up and down, bytes match",
      "part 2: 5242880 bytes",
      "part 7: 4 bytes",
      "parts out of order, one copied: bytes match, and a repeated complete answers the same",
      "part of an aborted upload: NoSuchUpload",
    ]);
  }, 180_000);

  test("presigned: a URL does what it was signed for, until it expires", async () => {
    const { key } = await issuedAccessKey();
    expect(await scenario("presigned", key)).toEqual([
      expect.stringMatching(/^put with an acl it did not sign: 4\d\d \w+$/),
      "get before the put: 404 NoSuchKey",
      "put: 200",
      "get: 200 by url",
      "get of another key: 403 SignatureDoesNotMatch",
      "put with a get URL: 403 SignatureDoesNotMatch",
      "get after it expired: 403 AccessDenied",
    ]);
  }, 60_000);

  test("trailer: over https the SDK streams its checksum after the body, in each algorithm", async () => {
    const { key } = await issuedAccessKey();
    const streamed = (name: string) => `STREAMING-UNSIGNED-PAYLOAD-TRAILER x-amz-checksum-${name}`;
    expect(await scenario("trailer", key)).toEqual(["crc32", "crc32c", "crc64nvme", "sha1", "sha256"].map(streamed));
  }, 60_000);

  test("refusals: a viewer only reads, and a key reaches no other bucket", async () => {
    const [mine, other] = await Promise.all([issuedAccessKey(), issuedAccessKey()]);
    const viewer = await mine.issue("viewer");
    const lines = await scenario("refusals", mine.key, {
      E2E_S3_VIEWER_ID: viewer.accessKeyId, E2E_S3_VIEWER_SECRET: viewer.secretAccessKey, E2E_S3_OTHER_BUCKET: other.bucket,
    });
    expect(lines).toHaveLength(13);
  }, 60_000);

  test("gocloud: the s3blob driver writes, reads, copies, lists and deletes", async () => {
    const { key } = await issuedAccessKey();
    expect(await scenario("gocloud", key)).toEqual([
      "write and read: bytes match, size 6291456, metadata map[k:v]",
      "listed: a/ dir=true",
      "listed: b.bin dir=false",
      "deleted: exists=false",
    ]);
  }, 180_000);
});

/** Sends what a client asks of the S3 host, whose name need not resolve, to the server under test. */
async function proxyToServer(): Promise<{ server: Server; url: string }> {
  const { hostname, port } = new URL(BASE);
  const server = createServer((req, res) => {
    const target = new URL(req.url!);
    const path = req.url!.slice(target.origin.length) || "/";
    const onward = httpRequest({ hostname, port, path, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    onward.on("error", () => res.destroy());
    req.pipe(onward);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe.runIf(S3_HOST && AWS)("AWS CLI", () => {
  let dir: string;
  let proxy: Awaited<ReturnType<typeof proxyToServer>>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "compat-s3-cli-"));
    proxy = await proxyToServer();
  });
  afterAll(async () => {
    proxy.server.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("cp, ls, head-object, a server-side cp, sync and rm", async () => {
    const { key, bucket } = await issuedAccessKey();
    const empty = join(dir, "empty");
    await writeFile(empty, "");
    const config = join(dir, "config");
    await writeFile(config, "[default]\ns3 =\n  addressing_style = path\n");
    // The proxy takes plain HTTP. A signature covers the host and not the scheme.
    const endpoint = key.endpoint.replace(/^https:/, "http:");
    const aws = async (...args: string[]) => (await run("aws", ["--endpoint-url", endpoint, ...args], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, HOME: dir, HTTP_PROXY: proxy.url, http_proxy: proxy.url, AWS_EC2_METADATA_DISABLED: "true", AWS_PAGER: "",
        AWS_CONFIG_FILE: config, AWS_SHARED_CREDENTIALS_FILE: empty,
        AWS_ACCESS_KEY_ID: key.accessKeyId, AWS_SECRET_ACCESS_KEY: key.secretAccessKey, AWS_REGION: key.region,
      },
    })).stdout;

    const small = Buffer.from("hello from the CLI");
    const large = randomBytes(9 * 1024 * 1024);
    await writeFile(join(dir, "small.txt"), small);
    await writeFile(join(dir, "large.bin"), large);
    await aws("s3", "cp", "small.txt", `s3://${bucket}/docs/small.txt`);
    await aws("s3", "cp", "large.bin", `s3://${bucket}/large.bin`);
    expect(await aws("s3", "ls", `s3://${bucket}/`)).toMatch(/PRE docs\/\n.* 9437184 large\.bin\n$/);

    const head = JSON.parse(await aws("s3api", "head-object", "--bucket", bucket, "--key", "large.bin")) as { ContentLength: number; ETag: string };
    expect(head).toMatchObject({ ContentLength: large.length, ETag: `"${createHash("md5").update(large).digest("hex")}"` });

    // By default the CLI reads the tags of a source over 8 MB, which Serve does not have.
    await aws("s3", "cp", "--copy-props", "metadata-directive", `s3://${bucket}/large.bin`, `s3://${bucket}/docs/copy.bin`);
    await aws("s3", "sync", `s3://${bucket}/docs`, "down");
    expect((await readFile(join(dir, "down", "small.txt"))).equals(small)).toBe(true);
    expect((await readFile(join(dir, "down", "copy.bin"))).equals(large)).toBe(true);

    await aws("s3", "rm", "--recursive", `s3://${bucket}/`);
    expect(await aws("s3api", "list-objects-v2", "--no-paginate", "--bucket", bucket, "--query", "KeyCount")).toBe("0\n");
  }, 180_000);
});
