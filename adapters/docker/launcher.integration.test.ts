// Runs against real containers; `npm run test:docker` starts them.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import { beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";
import { filenameHeader } from "../../shared/filename-header";
import { jobResponseSchema } from "../../shared/openapi";
import { signedHeaders, type RawRequest } from "../object-gateway/signer";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run this suite with npm run test:docker`);
  return value;
}

const BASE = required("DOCKER_TEST_URL");
const INTERNAL = required("DOCKER_TEST_INTERNAL_URL");
const NAME = required("DOCKER_TEST_NAME");
const STORE_ADDRESS = required("DOCKER_TEST_STORE_ADDRESS");
const INTERNAL_API_SECRET = required("INTERNAL_API_SECRET");
const STORE_SECRET = required("ROOT_SECRET_KEY");
const STORE_KEY_ID = required("ROOT_ACCESS_KEY");
const CALLBACK_HOST = "serve:8789";
const MIB = 1024 * 1024;

const run = promisify(execFile);
const docker = async (...args: string[]) => (await run("docker", args, { maxBuffer: 16 * MIB })).stdout.trim();

const uploadSchema = z.object({ asset: z.object({ id: z.string(), jobId: z.string().optional() }), url: z.string() });
const inspectSchema = z.tuple([z.object({
  Config: z.object({ Env: z.array(z.string()), User: z.string() }),
  Mounts: z.array(z.unknown()),
  State: z.object({ Status: z.string(), OOMKilled: z.boolean(), ExitCode: z.number() }),
  HostConfig: z.object({ Memory: z.number(), ReadonlyRootfs: z.boolean(), CapDrop: z.array(z.string()), SecurityOpt: z.array(z.string()) }),
  NetworkSettings: z.object({ Networks: z.record(z.string(), z.unknown()), Ports: z.record(z.string(), z.unknown()) }),
})]);

/** Without a login, whoever uploaded in a session may read its jobs. */
let session: Record<string, string> = {};

async function upload(filename: string, contentType: string, body: Uint8Array<ArrayBuffer>): Promise<string> {
  const response = await fetch(`${BASE}/api/v1/assets`, { method: "POST", headers: { ...session, "Content-Type": contentType, ...filenameHeader(filename) }, body });
  expect(response.status).toBe(201);
  const id = response.headers.get("X-Session-Id");
  if (id) session = { "X-Session-Id": id };
  return uploadSchema.parse(await response.json()).asset.id;
}

async function cron(): Promise<void> {
  const response = await fetch(`${INTERNAL}/internal/cron`, { method: "POST", headers: { Authorization: `Bearer ${INTERNAL_API_SECRET}` } });
  expect(response.status).toBe(200);
}

async function completed(jobId: string): Promise<void> {
  for (;;) {
    const { job } = jobResponseSchema.parse(await (await fetch(`${BASE}/api/v1/jobs/${jobId}`, { headers: session })).json());
    if (job.status === "completed") return;
    if (job.status === "failed") throw new Error(`job ${jobId} failed: ${job.error}`);
    await sleep(300);
  }
}

const inspect = async (container: string) => inspectSchema.parse(JSON.parse(await docker("inspect", container)))[0];

function zip(files: Record<string, Uint8Array>, { stored = false } = {}): Uint8Array<ArrayBuffer> {
  const local: Uint8Array[] = [];
  const central: Buffer[] = [];
  const compressed = new Map([...new Set(Object.values(files))].map((data) => [data, { packed: stored ? data : deflateRawSync(data), crc: crc32(data) }]));
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const { packed, crc } = compressed.get(data) ?? { packed: Buffer.alloc(0), crc: 0 };
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(stored ? 0 : 8, 4);
    common.writeUInt32LE(crc, 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(Buffer.byteLength(name), 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    const start = offset;
    local.push(Buffer.from("PK\x03\x04", "latin1"), common, Buffer.from(name), packed);
    central.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, tail, Buffer.from(name));
    offset = start + 4 + common.length + Buffer.byteLength(name) + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, directory, end]));
}

function png(width: number, height: number): Uint8Array<ArrayBuffer> {
  const chunk = (type: string, data: Buffer) => {
    const typed = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(crc32(typed), 4);
    return [frame.subarray(0, 4), typed, frame.subarray(4)];
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0], 8);
  const row = Buffer.from(Array.from({ length: width + 1 }, (_, x) => (x === 0 ? 0 : x % 256)));
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return new Uint8Array(Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), ...chunk("IHDR", header), ...chunk("IDAT", pixels), ...chunk("IEND", Buffer.alloc(0)),
  ]));
}

async function tarGz(files: Record<string, string>): Promise<Uint8Array<ArrayBuffer>> {
  const directory = await mkdtemp(join(tmpdir(), "tar-"));
  try {
    for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text);
    await run("tar", ["-czf", "out.tar.gz", ...Object.keys(files)], { cwd: directory, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    return new Uint8Array(await readFile(join(directory, "out.tar.gz")));
  } finally {
    await rm(directory, { recursive: true });
  }
}

/** Uploads an archive with one text file and returns the asset, once extracted. */
async function extracted(text: string): Promise<string> {
  const id = await upload("data.zip", "application/zip", zip({ "hello.txt": Buffer.from(text) }));
  await cron();
  await completed(id);
  return id;
}

const read = async (path: string) => {
  const response = await fetch(`${BASE}/files/${path}`);
  return { status: response.status, text: await response.text() };
};

describe("jobs", () => {
  test("a zip and a tar.gz are extracted, and their files are served", async () => {
    const zipped = await upload("data.zip", "application/zip", zip({ "dir/hello.txt": Buffer.from("from a zip") }));
    const tarred = await upload("data.tar.gz", "application/gzip", await tarGz({ "hello.txt": "from a tar" }));
    await cron();
    await Promise.all([completed(zipped), completed(tarred)]);
    expect(await read(`${zipped}/dir/hello.txt`)).toEqual({ status: 200, text: "from a zip" });
    expect(await read(`${tarred}/hello.txt`)).toEqual({ status: 200, text: "from a tar" });
  });

  test("the thumbnails of a large image", async () => {
    const id = await upload("large.png", "image/png", png(6000, 5000));
    await cron();
    const response = await fetch(`${BASE}/files/${id}?thumb=md`);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(response.status).toBe(200);
    expect(bytes.toString("latin1", 0, 4) + bytes.toString("latin1", 8, 12)).toBe("RIFFWEBP");
    expect(await docker("ps", "--all", "--quiet", "--filter", `name=serve-thumbnail-${id}`)).toBe("");
  });

  // 256 MiB is the least the settings allow, and lets 12 uploads run at a time. Each buffers up to
  // 10 MiB, or parts of that size. The entries are stored, because compressed ones pass through as they are,
  // and random, because the extractor compresses a .bin (a .jpg it sends as it is).
  test("many large files at once stay inside the memory limit", async () => {
    const small = randomBytes(10 * MIB - 1);
    const large = randomBytes(15 * MIB);
    const files = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`${i}.${i % 2 ? "jpg" : "bin"}`, i % 3 ? small : large]));
    const id = await upload("big.zip", "application/zip", zip(files, { stored: true }));
    await cron();
    await completed(id);
    await docker("wait", `serve-extract-${id}`);
    const { State, HostConfig } = await inspect(`serve-extract-${id}`);
    expect(HostConfig.Memory).toBe(256 * MIB);
    expect(State).toEqual({ Status: "exited", OOMKilled: false, ExitCode: 0 });
    const last = await fetch(`${BASE}/files/${id}/15.jpg`, { method: "HEAD" });
    expect(last.headers.get("Content-Length")).toBe(String(large.length));
  });

  test("the next tick removes containers that ended", async () => {
    const id = await extracted("text");
    await docker("wait", `serve-extract-${id}`);
    await cron();
    expect(await docker("ps", "--all", "--quiet", "--filter", `name=serve-extract-${id}`)).toBe("");
  });
});

describe("a container that was taken over", () => {
  type Answer = { status: number; body: string } | { error: string };
  let own: string;
  let other: string;
  let env: Record<string, string>;
  let container: Awaited<ReturnType<typeof inspect>>;

  beforeAll(async () => {
    other = await extracted("not yours");
    own = await extracted("mine");
    container = await inspect(`serve-extract-${own}`);
    env = Object.fromEntries(container.Config.Env.map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
  });

  /** Sends a request from inside the network of the jobs, exactly as written. */
  async function send(host: string, { method, target, headers, body }: RawRequest): Promise<Answer> {
    const [hostname, port] = host.split(":");
    const request = { hostname, port, method, path: target, headers, body: body === undefined ? undefined : String(body) };
    const script = `
      const { body, ...options } = JSON.parse(process.argv[1]);
      const done = (answer) => { console.log(JSON.stringify(answer)); process.exit(); };
      setTimeout(() => done({ error: "TIMEOUT" }), 4000);
      require("node:http").request(options, (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk)).on("end", () => done({ status: response.statusCode, body: text }));
      }).on("error", (e) => done({ error: e.code })).end(body);`;
    return JSON.parse(await docker("exec", `${NAME}-hostile`, "node", "-e", script, JSON.stringify(request)));
  }

  function s3(method: string, path: string, options: { body?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
    const request = { method, target: `/internal/object-store${path}`, ...options };
    const pair = { accessKeyId: env.OBJECT_STORE_ACCESS_KEY_ID, secretAccessKey: env.OBJECT_STORE_SECRET_ACCESS_KEY };
    return send(CALLBACK_HOST, { ...request, headers: signedHeaders(pair, request, CALLBACK_HOST) });
  }

  const callback = (path: string, token: string, body = "{}") => send(CALLBACK_HOST, {
    method: "POST", target: path, body, headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  });

  test("was given nothing but its run", () => {
    expect(Object.keys(env).sort()).toEqual([
      "ARCHIVE_FILENAME", "ARCHIVE_FORMAT", "ARCHIVE_KEY", "ASSET_ID", "AWS_REQUEST_CHECKSUM_CALCULATION", "AWS_RESPONSE_CHECKSUM_VALIDATION",
      "GOMEMLIMIT", "INTERNAL_API_SECRET", "JOB_ID", "MAX_CONCURRENCY", "OBJECT_STORE_ACCESS_KEY_ID", "OBJECT_STORE_BUCKET", "OBJECT_STORE_ENDPOINT",
      "OBJECT_STORE_PATH_STYLE", "OBJECT_STORE_REGION", "OBJECT_STORE_SECRET_ACCESS_KEY", "PATH", "SSL_CERT_FILE", "WORKER_API_URL",
    ]);
    const all = JSON.stringify(container);
    for (const secret of [INTERNAL_API_SECRET, STORE_SECRET, STORE_KEY_ID]) expect(all.includes(secret)).toBe(false);
    expect(container).toMatchObject({
      Mounts: [],
      Config: { User: "65532:65532" },
      HostConfig: { ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"] },
      NetworkSettings: { Ports: {} },
    });
    expect(Object.keys(container.NetworkSettings.Networks)).toEqual([`${NAME}-jobs`]);
  });

  test("still does its own work, so the refusals below are not a broken probe", async () => {
    expect(await s3("GET", `/files/assets/${own}/files/hello.txt`)).toMatchObject({ status: 200, body: "mine" });
    expect(await s3("PUT", `/files/assets/${own}/files/more.txt`, { body: "more" })).toMatchObject({ status: 200 });
    expect(await callback(`/api/internal/jobs/${own}/status`, env.INTERNAL_API_SECRET, '{"status":"completed"}')).toMatchObject({ status: 200 });
  });

  test.each(["GET", "HEAD", "PUT", "DELETE"])("cannot %s what belongs to others", async (method) => {
    for (const key of [
      `assets/${other}/files/hello.txt`, `assets/${other}/data.zip`, `assets/${own}/v/v1/files/hello.txt`, `assets/${own}/v/v1/data.zip`,
    ]) {
      expect(await s3(method, `/files/${key}`, method === "PUT" ? { body: "x" } : {}), key).toMatchObject({ status: 403 });
    }
    expect(await read(`${other}/hello.txt`)).toEqual({ status: 200, text: "not yours" });
  });

  test("cannot change its own source, copy, climb out, or list", async () => {
    expect(await s3("PUT", `/files/assets/${own}/data.zip`, { body: "x" })).toMatchObject({ status: 403 });
    expect(await s3("PUT", `/files/assets/${own}/files/x`, { body: "", headers: { "x-amz-copy-source": `/files/assets/${other}/data.zip` } })).toMatchObject({ status: 403 });
    expect(await s3("GET", `/files/assets/${own}/files/../../${other}/files/hello.txt`)).toMatchObject({ status: 400 });
    for (const path of ["", "/", "/files", "/files/", "/files?list-type=2", `/files/?prefix=assets/${other}/`, "/files?uploads="]) {
      const answer = await s3("GET", path);
      expect(answer, path).toHaveProperty("status");
      expect("status" in answer && answer.status, path).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(answer), path).not.toContain(other);
    }
  });

  test("cannot speak for another job, or call anything else", async () => {
    const token = env.INTERNAL_API_SECRET;
    expect(await callback(`/api/internal/jobs/${other}/status`, token, '{"status":"failed"}')).toMatchObject({ status: 401 });
    expect(await callback("/internal/cron", token)).toMatchObject({ status: 401 });
    expect(await callback("/api/v1/assets", token)).toMatchObject({ status: 404 });
    expect(await send(CALLBACK_HOST, { method: "GET", target: `/files/${other}/hello.txt` })).toMatchObject({ status: 404 });
    await completed(other);
  });

  test("gets nothing from the public port", async () => {
    for (const target of ["/api/v1/health", `/files/${other}/hello.txt`]) {
      expect(await send("serve:8788", { method: "GET", target, headers: { host: new URL(BASE).host } }), target).toMatchObject({ status: 403 });
    }
  });

  test("reaches neither the store nor the internet", async () => {
    const get = { method: "GET", target: "/" };
    expect(await send("store:7070", get)).toHaveProperty("error");
    expect(await send(`${STORE_ADDRESS}:7070`, get)).toHaveProperty("error");
    expect(await send("1.1.1.1:80", get)).toHaveProperty("error");
    expect(await send("169.254.169.254:80", get)).toHaveProperty("error");
    expect(await send("example.com:80", get)).toHaveProperty("error");
    // The same address answers a container of the store's own network.
    const status = await docker("exec", `${NAME}-serve`, "node", "-e", `fetch("http://${STORE_ADDRESS}:7070/").then((r) => console.log(r.status))`);
    expect(Number(status)).toBeGreaterThanOrEqual(200);
  });
});
