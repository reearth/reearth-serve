// Real sockets, because a path with dot segments does not survive a URL.
import { once } from "node:events";
import http from "node:http";
import { createServer, type AddressInfo } from "node:net";
import type { ServerType } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signedHeaders, type RawRequest } from "../../adapters/object-gateway/signer";
import { fakeStore, SECRET as STORE_SECRET, type FakeStore } from "../../adapters/s3/fake-store";
import { RunGrantCodec, type RunGrant } from "../../core/container/grant";
import { buildNodeRuntime, type NodeRuntime } from "./deps";
import { listen } from "./index";

const SECRET = "internal-secret-of-32-characters";
const CALLBACK_HOST = "serve.internal:8788";
const BASE_HOST = "serve.example.test";
const FILES = "/internal/object-store/files";
const codec = new RunGrantCodec(SECRET);
const grant: RunGrant = {
  kind: "extract", jobId: "job1", assetId: "a1", versionId: "v1", sourceKey: "assets/a1/v/v1/data.zip",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

let servers: ServerType[] = [];
let store: FakeStore;
let runtime: NodeRuntime;
let port: number;

beforeEach(async () => {
  store = await fakeStore((req, res) => {
    // The cron looks for objects nothing refers to.
    if (req.url?.includes("list-type=2")) return res.end("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
    req.resume().on("end", () => res.setHeader("ETag", '"e"').setHeader("Content-Length", 6).end(req.method === "GET" ? "stored" : undefined));
  });
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  port = (probe.address() as AddressInfo).port;
  await new Promise((resolve) => probe.close(resolve));
  runtime = buildNodeRuntime({
    PORT: String(port),
    BASE_URL: `https://${BASE_HOST}`,
    CONTAINER_CALLBACK_URL: `http://${CALLBACK_HOST}`,
    INTERNAL_API_SECRET: SECRET,
    SITE_HOST_SUFFIX: ".sites.example.net",
    SITE_REGISTRABLE_DOMAIN: "example.net",
    CONTAINER_LAUNCHER: "docker",
    CONTAINER_NETWORK: "jobs",
    CONTAINER_EXTRACTOR_IMAGE: "extractor",
    OBJECT_STORE_ENDPOINT: store.config.endpoint,
    OBJECT_STORE_ACCESS_KEY_ID: store.config.accessKeyId,
    OBJECT_STORE_SECRET_ACCESS_KEY: STORE_SECRET,
    OBJECT_STORE_BUCKET: store.config.bucket,
  });
  const now = Date.now();
  await runtime.deps.jobs.save({ id: "job1", assetId: "a1", versionId: "v1", type: "archive-extraction", status: "running", createdAt: now, updatedAt: now });
  await runtime.deps.jobs.save({ id: "job2", assetId: "a2", type: "archive-extraction", status: "running", createdAt: now, updatedAt: now });
  await new Promise<void>((resolve) => (servers = listen(runtime, resolve)));
});

afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => {
    server.close(resolve);
    if ("closeAllConnections" in server) server.closeAllConnections();
  })));
});

type Sent = { status: number; body: string };

function send({ method, target, headers, body }: RawRequest, host = CALLBACK_HOST): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const request = http.request({ port, host: "127.0.0.1", method, path: target, headers: { host, ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

const authorized = (token: string) => ({ authorization: `Bearer ${token}` });
const signed = async (request: RawRequest, host = CALLBACK_HOST): Promise<RawRequest> => ({
  ...request, headers: signedHeaders(await codec.s3KeyPair(grant), request, host),
});

describe("the callback host", () => {
  test("answers internal endpoints only", async () => {
    for (const target of ["/", "/api/v1/health", "/files/a1", "/internal/other", "/internal/object-store"]) {
      expect(await send({ method: "GET", target }), target).toMatchObject({ status: 404 });
    }
    expect((await send({ method: "POST", target: "/internal/cron", headers: authorized(SECRET) })).status).toBe(200);
    expect((await send({ method: "GET", target: "/api/internal/assets/a1/exists", headers: authorized(SECRET) })).status).toBe(404);
  });

  test("passes a signed object request on, both ways", async () => {
    const read = await send(await signed({ method: "GET", target: `${FILES}/assets/a1/v/v1/files/x?x-id=GetObject` }));
    expect(read).toEqual({ status: 200, body: "stored" });
    const body = Buffer.alloc(3_000_000, 7);
    expect((await send(await signed({ method: "PUT", target: `${FILES}/assets/a1/v/v1/files/x`, body }))).status).toBe(200);
    expect(store.requests.map((r) => [r.method, r.url, r.headers["content-length"]])).toEqual([
      ["GET", "/bkt/assets/a1/v/v1/files/x", undefined],
      ["PUT", "/bkt/assets/a1/v/v1/files/x", "3000000"],
    ]);
  });

  test("a path with dot segments never reaches the store", async () => {
    for (const path of ["files/../../../../a2/data.zip", "files/%2e%2e/x", "../../../../internal/cron"]) {
      const { status } = await send(await signed({ method: "GET", target: `${FILES}/assets/a1/v/v1/${path}` }));
      expect([400, 403], path).toContain(status);
    }
    expect((await send(await signed({ method: "GET", target: `/x/..${FILES}/assets/a1/v/v1/files/x` }))).status).toBe(404);
    expect(store.requests).toEqual([]);
  });
});

test("the public host has no object gateway when containers use another host", async () => {
  const target = `${FILES}/assets/a1/v/v1/files/x`;
  expect((await send(await signed({ method: "GET", target }, BASE_HOST), BASE_HOST)).status).toBe(404);
  expect((await send({ method: "GET", target: "/api/v1/health" }, BASE_HOST)).status).toBe(200);
});
