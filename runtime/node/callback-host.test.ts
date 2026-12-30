// Real sockets, because a path with dot segments does not survive a URL.
import http from "node:http";
import { BlockList } from "node:net";
import type { ServerType } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signedHeaders, type RawRequest } from "../../adapters/object-gateway/signer";
import { fakeStore, SECRET as STORE_SECRET, type FakeStore } from "../../adapters/s3/fake-store";
import { RunGrantCodec, type RunGrant } from "../../core/container/grant";
import { buildNodeRuntime, type NodeRuntime } from "./deps";
import { freePort } from "./free-port";
import { listen } from "./index";
import { PLAIN_NODE, type Platform } from "./platform";
import { setUpDockerLauncher } from "../../adapters/docker/launcher";

const SECRET = "internal-secret-of-32-characters";
const CALLBACK_HOST = "serve.internal:8788";
const BASE_HOST = "serve.example.test";
const FILES = "/internal/object-store/files";
const codec = new RunGrantCodec(SECRET);
const grant: RunGrant = {
  kind: "extract", jobId: "job1", assetId: "a1", versionId: "v1", sourceKey: "assets/a1/v/v1/data.zip",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

/** As on Cloud Run, where a server has one port and so answers one side. */
const ONE_PORT: Platform = { ...PLAIN_NODE, launchers: { docker: (env) => ({ ...setUpDockerLauncher(env), onePort: true }) } };

let servers: ServerType[] = [];
let store: FakeStore;
let runtime: NodeRuntime;
let port: number;

const settings = () => ({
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

beforeEach(async () => {
  store = await fakeStore((req, res) => {
    // The cron looks for objects nothing refers to.
    if (req.url?.includes("list-type=2")) return res.end("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
    req.resume().on("end", () => res.setHeader("ETag", '"e"').setHeader("Content-Length", 6).end(req.method === "GET" ? "stored" : undefined));
  });
  await start("internal");
});

async function start(side: "public" | "internal"): Promise<void> {
  port = await freePort();
  runtime = buildNodeRuntime({ ...settings(), SERVE_SIDE: side }, undefined, ONE_PORT);
  const now = Date.now();
  await runtime.deps.jobs.save({ id: "job1", assetId: "a1", versionId: "v1", type: "archive-extraction", status: "running", createdAt: now, updatedAt: now });
  await runtime.deps.jobs.save({ id: "job2", assetId: "a2", type: "archive-extraction", status: "running", createdAt: now, updatedAt: now });
  await new Promise<void>((resolve) => (servers = listen(runtime, resolve)));
}

async function close(): Promise<void> {
  await Promise.all(servers.map((server) => new Promise((resolve) => {
    server.close(resolve);
    if ("closeAllConnections" in server) server.closeAllConnections();
  })));
}
afterEach(close);

type Sent = { contentType?: string; status: number; body: string };

function send({ method, target, headers, body }: RawRequest, host = CALLBACK_HOST, to = port): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const request = http.request({ port: to, host: "127.0.0.1", method, path: target, headers: { host, ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ contentType: response.headers["content-type"], status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

const authorized = (token: string) => ({ authorization: `Bearer ${token}` });
const signed = async (request: RawRequest, host = CALLBACK_HOST): Promise<RawRequest> => ({
  ...request, headers: signedHeaders(await codec.s3KeyPair(grant), request, host),
});

describe("a server for the internal side", () => {
  test("answers internal endpoints only, whatever the host", async () => {
    for (const host of [CALLBACK_HOST, BASE_HOST, "anything.sites.example.net"]) {
      expect((await send({ method: "GET", target: "/api/v1/health" }, host)).status, host).toBe(404);
      expect((await send({ method: "POST", target: "/internal/cron", headers: authorized(SECRET) }, host)).status, host).toBe(200);
    }
    for (const target of ["/", "/api/v1/health", "/files/a1", "/internal/other", "/internal/object-store"]) {
      expect(await send({ method: "GET", target }), target).toMatchObject({ status: 404 });
    }
    expect((await send({ method: "POST", target: "/internal/cron", headers: authorized(SECRET) })).status).toBe(200);
    expect((await send({ method: "GET", target: "/api/internal/assets/a1/exists", headers: authorized(SECRET) })).status).toBe(404);
  });

  test("passes a signed object request on, both ways", async () => {
    const read = await send(await signed({ method: "GET", target: `${FILES}/assets/a1/v/v1/files/x?x-id=GetObject` }));
    expect(read).toMatchObject({ status: 200, body: "stored" });
    const body = Buffer.alloc(3_000_000, 7);
    expect((await send(await signed({ method: "PUT", target: `${FILES}/assets/a1/v/v1/files/x`, body }))).status).toBe(200);
    expect(store.requests.map((r) => [r.method, r.url, r.headers["content-length"]])).toEqual([
      ["GET", "/bkt/assets/a1/v/v1/files/x", undefined],
      // How much a run may store depends on the size of its source.
      ["HEAD", "/bkt/assets/a1/v/v1/data.zip", undefined],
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

describe("a server for the public side", () => {
  beforeEach(async () => {
    await close();
    await start("public");
  });

  test.each([CALLBACK_HOST, BASE_HOST])("refuses internal endpoints to a caller that names the host %s", async (host) => {
    for (const target of ["/internal/cron", "/internal%2Fcron", "/api/internal/jobs/job1/status"]) {
      expect((await send({ method: "POST", target, headers: authorized(SECRET) }, host)).status, target).toBe(404);
    }
    const target = `${FILES}/assets/a1/v/v1/files/x`;
    expect((await send(await signed({ method: "GET", target }, host), host)).status).toBe(404);
    expect(store.requests).toEqual([]);
  });

  test("answers clients", async () => {
    expect((await send({ method: "GET", target: "/api/v1/health" }, BASE_HOST)).status).toBe(200);
  });
});

test("one port needs a side, and two ports have one each", () => {
  const load = (env: object, platform?: Platform) => () => buildNodeRuntime({ ...settings(), ...env }, undefined, platform);
  expect(load({}, ONE_PORT)).toThrow("SERVE_SIDE");
  expect(load({ SERVE_SIDE: "both" }, ONE_PORT)).toThrow('SERVE_SIDE must be "public" or "internal"');
  expect(load({ SERVE_SIDE: "public", INTERNAL_PORT: "1234" })).toThrow("SERVE_SIDE");
  expect(load({ SERVE_SIDE: "public" })).toThrow("INTERNAL_PORT");
});

describe("a port of its own for containers", () => {
  let internalPort: number;
  const cron = (target = "/internal/cron"): RawRequest => ({ method: "POST", target, headers: authorized(SECRET) });
  const open = async (jobs: BlockList | null = null) => {
    await close();
    internalPort = await freePort();
    runtime = buildNodeRuntime({ ...settings(), INTERNAL_PORT: String(internalPort) });
    await new Promise<void>((resolve) => (servers = listen(runtime, resolve, jobs)));
  };

  test("answers internal paths there, whatever the host, and nothing else", async () => {
    await open();
    for (const host of [CALLBACK_HOST, BASE_HOST, "anything.sites.example.net"]) {
      expect((await send(cron(), host, internalPort)).status, host).toBe(200);
      expect((await send({ method: "GET", target: "/api/v1/health" }, host, internalPort)).status, host).toBe(404);
      expect((await send({ method: "GET", target: "/files/a1/x" }, host, internalPort)).status, host).toBe(404);
    }
    const object = await signed({ method: "GET", target: `${FILES}/assets/a1/data.zip` });
    expect((await send(object, CALLBACK_HOST, internalPort)).status).not.toBe(404);
  });

  test("and answers none of them on the public port, however they are written", async () => {
    await open();
    for (const target of ["/internal/cron", "/internal%2Fcron", "/x/../internal/cron", "/api/%69nternal/jobs/job1/status", "/api/%69nternal/jobs/%FF/status", `${FILES}/a1/v/v1/data.zip`]) {
      expect((await send(cron(target), BASE_HOST)).status, target).toBe(404);
    }
    expect((await send({ method: "GET", target: "/api/v1/health" }, BASE_HOST)).status).toBe(200);
  });

  test("and refuses containers on the public port", async () => {
    const jobs = new BlockList();
    jobs.addAddress("127.0.0.1");
    await open(jobs);
    const blocked = await send({ method: "GET", target: "/api/%761/health" }, BASE_HOST);
    expect(blocked.status).toBe(403);
    expect(blocked.contentType).toBe("application/problem+json");
    const probe = await send({ method: "GET", target: "/api/v1/health" }, "192.0.2.10");
    expect(JSON.parse(probe.body)).toMatchObject({ code: "address_blocked", status: 403 });
    expect(JSON.parse((await send({ method: "GET", target: "/api/v1/health" }, "host.sites.example.net")).body)).toEqual({ error: "Forbidden" });
    expect(JSON.parse(blocked.body)).toEqual({ title: "Forbidden", status: 403, code: "address_blocked", detail: "Forbidden" });
    expect(JSON.parse((await send({ method: "GET", target: "/files/a" }, BASE_HOST)).body)).toEqual({ error: "Forbidden" });
    expect((await send(cron(), CALLBACK_HOST, internalPort)).status).toBe(200);
  });
});
