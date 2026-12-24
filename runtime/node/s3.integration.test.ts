// Runs against a real server; `npm run test:s3` starts one.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { S3Client } from "../../adapters/s3/client";
import { parseS3Config } from "../../adapters/s3/config";

const READY_TIMEOUT_MS = 20_000;
const ENTRYPOINT = fileURLToPath(new URL("./start.ts", import.meta.url));

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run this suite with npm run test:s3`);
  return value;
}

const objectStore = {
  OBJECT_STORE_ENDPOINT: required("S3_TEST_ENDPOINT"),
  OBJECT_STORE_ACCESS_KEY_ID: required("S3_TEST_ACCESS_KEY_ID"),
  OBJECT_STORE_SECRET_ACCESS_KEY: required("S3_TEST_SECRET_ACCESS_KEY"),
  OBJECT_STORE_REGION: required("S3_TEST_REGION"),
  OBJECT_STORE_BUCKET: `serve-node-${crypto.randomUUID()}`,
};

let directory: string;
let port: number;
let server: { process: ChildProcess; output: () => string } | undefined;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

const url = (path: string) => `http://localhost:${port}${path}`;

async function start(): Promise<void> {
  let output = "";
  const child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", ENTRYPOINT], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      SQLITE_PATH: join(directory, "serve.sqlite"),
      ANONYMOUS_UPLOAD_ENABLED: "true",
      ...objectStore,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server = { process: child, output: () => output };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await fetch(url("/api/v1/health")).then((r) => r.ok, () => false))) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`the server did not start:\n${output}`);
    await sleep(100);
  }
}

async function stop(): Promise<void> {
  const child = server?.process;
  server = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

async function restart(): Promise<void> {
  await stop();
  await start();
}

beforeAll(async () => {
  const config = parseS3Config(objectStore);
  if (!config) throw new Error("the test configuration is empty");
  await new S3Client(config).sendForHeaders({ operation: "CreateBucket", method: "PUT", path: "bucket" });
  directory = await mkdtemp(join(tmpdir(), "serve-node-s3-"));
  port = await freePort();
});
afterEach(stop);
afterAll(() => rm(directory, { recursive: true, force: true }));

const content = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31 + (i >> 8)) & 0xff);

async function expectServed(fileUrl: string): Promise<void> {
  const whole = await fetch(fileUrl);
  expect(whole.status).toBe(200);
  expect(Buffer.compare(new Uint8Array(await whole.arrayBuffer()), content)).toBe(0);

  const part = await fetch(fileUrl, { headers: { Range: "bytes=1000-200999" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("Content-Range")).toBe(`bytes 1000-200999/${content.byteLength}`);
  expect(Buffer.compare(new Uint8Array(await part.arrayBuffer()), content.subarray(1000, 201_000))).toBe(0);
}

describe("the Node runtime with an object store", () => {
  test("an uploaded file is served, whole and in part, after a restart", async () => {
    await start();
    const uploaded = await fetch(url("/api/v1/assets"), {
      method: "POST",
      headers: { "X-Filename": "photo.png", "Content-Type": "image/png" },
      body: content,
    });
    expect(uploaded.status).toBe(201);
    const { url: fileUrl } = (await uploaded.json()) as { url: string };

    await restart();
    await expectServed(fileUrl);
  });

  test("a presigned upload can be completed after a restart", async () => {
    await start();
    const created = await fetch(url("/api/v1/assets/uploads"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "photo.png", contentType: "image/png", size: content.byteLength }),
    });
    expect(created.status).toBe(201);
    const session = (await created.json()) as { uploadId: string; url: string; headers: Record<string, string> };
    expect(new URL(session.url).origin).toBe(objectStore.OBJECT_STORE_ENDPOINT);
    const put = await fetch(session.url, { method: "PUT", headers: session.headers, body: content });
    expect(put.status).toBe(200);

    await restart();
    const completed = await fetch(url(`/api/v1/assets/uploads/${session.uploadId}/complete`), {
      method: "POST",
      headers: { "X-Session-Id": created.headers.get("X-Session-Id") ?? "" },
    });
    expect(completed.status).toBe(201);
    await expectServed(((await completed.json()) as { url: string }).url);
  });

  test("startup names the bucket and no credential", async () => {
    await start();
    await expect.poll(() => server?.output()).toContain(objectStore.OBJECT_STORE_BUCKET);
    expect(server?.output()).not.toContain(objectStore.OBJECT_STORE_ACCESS_KEY_ID);
    expect(server?.output()).not.toContain(objectStore.OBJECT_STORE_SECRET_ACCESS_KEY);
  });
});
