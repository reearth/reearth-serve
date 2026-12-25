import { spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AwsClient } from "aws4fetch";
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from "jose";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { zipOf } from "../adapters/memory/mount-fixture";
import { api, onHost, selfSignedBearer, type KeyFile } from "./compat-helpers";
import { BASE, MOCK_OIDC, signToken } from "./helpers";

const UPSTREAM = process.env.E2E_UPSTREAM_ENDPOINT;
const { port } = new URL(BASE);
const GCS_HOST = `storage.localhost:${port}`;
const OBJECTS_HOST = `objects.serve-e2e.test:${port}`;
const S3_HOST = `s3.serve-e2e.test:${port}`;
const AUDIENCE = "https://app.example.test/api/notify";
const CRON_SECRET = "e2e-upstream-cron";

type Push = { authorization: string; body: { message: { data: string; messageId: string } } };

/** A Pub/Sub push endpoint: it takes a message only with a token it can check against the issuer's published keys. */
async function pushEndpoint() {
  const taken: Push[] = [];
  const state = { failures: 0, refused: 0 };
  const verified = async (authorization: string) => {
    const token = authorization.replace("Bearer ", "");
    const { keys } = JSON.parse((await onHost(GCS_HOST, "/.well-known/jwks.json", {})).body) as { keys: (JWK & { kid: string })[] };
    const key = keys.find((k) => k.kid === decodeProtectedHeader(token).kid);
    const { payload } = await jwtVerify(token, await importJWK(key!, "RS256"), { issuer: `http://${GCS_HOST}`, audience: AUDIENCE, algorithms: ["RS256"] });
    if (payload.email !== "archive-notice@storage.localhost" || payload.email_verified !== true) throw new Error("another caller");
  };
  const server: Server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => void (async () => {
      if (state.failures > 0) {
        state.failures--;
        return res.writeHead(503).end();
      }
      const authorization = req.headers.authorization ?? "";
      try {
        await verified(authorization);
      } catch {
        state.refused++;
        return res.writeHead(401).end();
      }
      taken.push({ authorization, body: JSON.parse(text) as Push["body"] });
      res.writeHead(200).end();
    })());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { taken, state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe.runIf(UPSTREAM)("an upstream", () => {
  const store = new AwsClient({
    accessKeyId: process.env.E2E_UPSTREAM_ACCESS_KEY_ID ?? "", secretAccessKey: process.env.E2E_UPSTREAM_SECRET_ACCESS_KEY ?? "", service: "s3", region: "us-east-1",
  });
  const bucket = `up-${crypto.randomUUID().slice(0, 8)}`;
  const buckets = (path = "") => `/projects/${projectId}/compat/buckets${path}`;
  let [dir, admin, projectId, bearer] = ["", "", "", ""];
  let server: ChildProcess | null = null;
  let push: Awaited<ReturnType<typeof pushEndpoint>>;
  let s3: AwsClient;

  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const gone = new Promise((resolve) => server!.once("exit", resolve));
    server.kill("SIGTERM");
    await gone;
  }

  async function start(settings: Record<string, string>) {
    await stop();
    server = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", "runtime/node/start.ts"], {
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env, PORT: port, BASE_URL: BASE, SQLITE_PATH: join(dir, "serve.db"), INTERNAL_API_SECRET: CRON_SECRET, SIGNING_SECRET: "e2e-signing-e2e-signing-e2e-signing",
        OIDC_ISSUER_URL: `${MOCK_OIDC}/`, OIDC_AUDIENCE: "e2e-audience", CONTAINER_LAUNCHER: "none",
        SITE_HOST_SUFFIX: `.localhost:${port}`, SITE_REGISTRABLE_DOMAIN: "localhost", SITE_DOMAIN_IS_PUBLIC_SUFFIX: "true",
        COMPAT_GCS_HOST: GCS_HOST, COMPAT_OBJECTS_HOST: OBJECTS_HOST, COMPAT_S3_HOST: S3_HOST,
        COMPAT_SECRET_KEYS: JSON.stringify({ active: "e2e", keys: { e2e: Buffer.alloc(32, 5).toString("base64") } }),
        ...settings,
      },
    });
    await vi.waitFor(async () => expect((await fetch(`${BASE}/api/v1/health`)).status).toBe(200), { timeout: 60_000, interval: 200 });
  }

  const cron = async () => expect((await fetch(`${BASE}/internal/cron`, { method: "POST", headers: { Authorization: `Bearer ${CRON_SECRET}` } })).status).toBe(200);
  const seed = async (key: string, body: string | Uint8Array, headers: Record<string, string> = {}) =>
    expect((await store.fetch(`${UPSTREAM}/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`, { method: "PUT", body: body as BodyInit, headers })).status).toBe(200);
  const gcs = (method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
    onHost(GCS_HOST, path, { Authorization: bearer, ...(body !== undefined && { "Content-Length": String(Buffer.byteLength(body)) }), ...headers }, method, body);
  const object = (key: string) => `/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}`;
  const anyone = (key: string, headers: Record<string, string> = {}) => onHost(OBJECTS_HOST, `/${bucket}/${key}`, headers);
  async function overS3(method: string, key: string) {
    const signed = await s3.sign(`http://${S3_HOST}/${bucket}/${key}`, { method, headers: { "x-amz-content-sha256": createHash("sha256").update("").digest("hex") } });
    return onHost(S3_HOST, `/${bucket}/${key}`, Object.fromEntries(signed.headers), method);
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "serve-upstream-"));
    push = await pushEndpoint();
    expect((await store.fetch(`${UPSTREAM}/${bucket}`, { method: "PUT" })).status).toBe(200);
    await seed("assets/aa/bb/photo.jpg", "0123456789", { "Content-Type": "image/jpeg", "x-amz-meta-app": "7" });
    await seed("assets/aa/cc/city.zip", zipOf("a.json"), { "Content-Type": "application/zip" });
    await seed("assets/aa/cc/city/a.json", "extracted by the old service", { "Content-Type": "application/json" });
    await seed("assets/aa/dd/gone.txt", "gone");
    await seed("assets/aa/dd/日本 語+&.txt", "named");

    await start({});
    admin = await signToken({ sub: `upstream-${bucket}` });
    const { workspace } = await (await api(admin, "POST", "/workspaces", { name: "upstream" })).json() as { workspace: { id: string } };
    ({ project: { id: projectId } } = await (await api(admin, "POST", "/projects", { name: "upstream", workspaceId: workspace.id })).json() as { project: { id: string } });

    const profile = (owner: string) => ({
      endpoint: UPSTREAM, region: "us-east-1", bucket, projectId: owner,
      accessKeyId: process.env.E2E_UPSTREAM_ACCESS_KEY_ID, secretAccessKey: process.env.E2E_UPSTREAM_SECRET_ACCESS_KEY,
    });
    const key = { ...generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }), kid: "e2e" };
    await start({
      COMPAT_UPSTREAMS: JSON.stringify({ old: profile(projectId), foreign: profile("another-project") }),
      COMPAT_ARCHIVE_NOTICE: JSON.stringify({ url: push.url, audience: AUDIENCE, projectId, bucket, messageType: "extracted", metadataKey: "app-id", idField: "assetId" }),
      COMPAT_NOTICE_KEY: JSON.stringify({ keys: [key] }),
    });
    const created = await api(admin, "POST", buckets(), {
      name: bucket, mount: { prefix: "assets/", depth: 2, strip: "skip-top" }, defaultObjectAccess: "public", upstream: "old",
    });
    expect(created.status).toBe(201);
    bearer = await selfSignedBearer(await (await api(admin, "POST", `/projects/${projectId}/compat/credentials`, { bucket, role: "editor" })).json() as KeyFile);
    const access = await (await api(admin, "POST", `/projects/${projectId}/compat/credentials`, { bucket, role: "editor", protocol: "s3" })).json() as { accessKeyId: string; secretAccessKey: string };
    s3 = new AwsClient({ ...access, service: "s3", region: "us-east-1" });
  }, 180_000);

  afterAll(async () => {
    await stop();
    await push?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("another project's profile is refused like an unknown one", async () => {
    const answers = await Promise.all(["foreign", "none"].map(async (upstream) => {
      const res = await api(admin, "PATCH", buckets(`/${bucket}`), { upstream });
      return [res.status, await res.text()];
    }));
    expect(answers[0][0]).toBe(400);
    expect(answers[0]).toEqual(answers[1]);
  });

  test("its objects are read through each API and by anyone, before any copy", async () => {
    const key = "assets/aa/bb/photo.jpg";
    expect(await gcs("GET", `/${bucket}/${key}`)).toMatchObject({ status: 200, body: "0123456789" });
    expect(JSON.parse((await gcs("GET", object(key))).body)).toMatchObject({ size: "10", contentType: "image/jpeg", metadata: { app: "7" } });
    expect(await overS3("GET", key)).toMatchObject({ status: 200, body: "0123456789", headers: { "x-amz-meta-app": "7" } });
    expect(await overS3("HEAD", key)).toMatchObject({ status: 200, headers: { "content-length": "10" } });
    expect(await anyone(key, { Range: "bytes=2-4" })).toMatchObject({ status: 206, body: "234", headers: { "content-range": "bytes 2-4/10" } });
    expect(await gcs("GET", `/${bucket}/${"assets/aa/dd/日本 語+&.txt".split("/").map(encodeURIComponent).join("/")}`)).toMatchObject({ status: 200, body: "named" });
    expect(await anyone("assets/aa/cc/city/a.json")).toMatchObject({ status: 200, body: "extracted by the old service" });
    expect((await anyone("assets/aa/bb/none.jpg")).status).toBe(404);
  });

  test("a delete holds though the upstream still has the object", async () => {
    const key = "assets/aa/dd/gone.txt";
    expect(await anyone(key)).toMatchObject({ status: 200, body: "gone" });
    expect((await gcs("DELETE", object(key))).status).toBe(204);
    expect([(await anyone(key)).status, (await gcs("GET", `/${bucket}/${key}`)).status, (await overS3("HEAD", key)).status]).toEqual([404, 404, 404]);
  });

  test("what was read and what was asked for is copied, and stays when the upstream goes", async () => {
    const queued = await api(admin, "POST", buckets(`/${bucket}/imports`), { keys: ["assets/aa/cc/city.zip", "assets/aa/dd/gone.txt", "missing.txt"] });
    expect(queued.status).toBe(202);
    const progress = async () => await (await api(admin, "GET", buckets(`/${bucket}/imports`))).json() as { counts: Record<string, number>; failures: unknown[] };
    await expect.poll(async () => {
      await cron();
      const { counts } = await progress();
      return counts.queued + counts.running;
    }, { timeout: 30_000, interval: 200 }).toBe(0);
    expect(await progress()).toMatchObject({ counts: { done: 3, skipped: 1, failed: 1 }, failures: [{ key: "missing.txt", error: "missing" }] });

    expect((await api(admin, "PATCH", buckets(`/${bucket}`), { upstream: null })).status).toBe(200);
    expect(await anyone("assets/aa/bb/photo.jpg")).toMatchObject({ status: 200, body: "0123456789" });
    expect(await anyone("assets/aa/cc/city/a.json")).toMatchObject({ status: 200, body: "body of a.json" });
    expect((await anyone("assets/aa/dd/gone.txt")).status).toBe(404);
    expect(push.taken).toEqual([]);
  });

  test("an archive's notice is taken by a consumer that checks its token, once, after a failure too", async () => {
    push.state.failures = 1;
    const key = "assets/aa/ee/new.zip";
    const zip = Buffer.from(zipOf("b.json")).toString("latin1");
    const put = await onHost(GCS_HOST, `/${bucket}/${key}`, { Authorization: bearer, "Content-Length": String(zip.length), "Content-Type": "application/zip" }, "PUT", Buffer.from(zip, "latin1") as unknown as string);
    expect(put.status).toBe(200);
    const id = { metadata: { "app-id": "asset-1" } };
    expect(await gcs("PATCH", object(key), JSON.stringify(id), { "Content-Type": "application/json" })).toMatchObject({ status: 200 });
    await cron();
    expect([push.taken.length, push.state.failures]).toEqual([0, 0]);
    await expect.poll(async () => {
      await cron();
      return push.taken.length;
    }, { timeout: 90_000, interval: 5_000 }).toBe(1);
    expect(JSON.parse(atob(push.taken[0].body.message.data))).toEqual({ type: "extracted", assetId: "asset-1", status: "done" });
    expect(push.state.refused).toBe(0);
    await cron();
    expect(push.taken).toHaveLength(1);
    expect(await gcs("GET", `/${bucket}/assets/aa/ee/new/b.json`)).toMatchObject({ status: 200, body: "body of b.json" });
  }, 120_000);
});
