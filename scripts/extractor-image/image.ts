/** Runs the deployed extractor image as the Worker does, next to an S3 server and a server for its status calls. */
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import { promisify } from "node:util";
import { unstable_readConfig } from "wrangler";
import { buildDeps } from "../../adapters/cloudflare/cloudflare-deps";
import { S3Client } from "../../adapters/s3/client";
import { parseS3Config } from "../../adapters/s3/config";
import { S3FileStorage } from "../../adapters/s3/storage";
import { createArchiveCache } from "../../core/archive";
import type { ArchiveExtractorParams } from "../../core/container/port";

const ROOT = path.resolve(import.meta.dirname, "../..");
const HOST = "host.docker.internal";
/** The only region R2 has, and the one the extractor signs for. */
const REGION = "auto";
/** What Cloudflare gives an instance: https://developers.cloudflare.com/containers/platform-details/limits/ */
const INSTANCES: Record<string, { cpus: number; memoryMiB: number }> = {
  "standard-4": { cpus: 4, memoryMiB: 12 * 1024 },
};

const execute = promisify(execFile);
const docker = async (...args: string[]) => (await execute("docker", args, { maxBuffer: 64 << 20 })).stdout.trim();

export interface StatusCall {
  jobId: string;
  authorized: boolean;
  body: {
    status: string; fileCount?: number; totalFiles?: number; failedFiles?: number; error?: string; permanent?: boolean;
    container?: { index: string; pack?: string; entryCount: number; rootPrefix: string; format: string };
  };
}

/** Object storage as the Worker is told about it. */
export interface Store { endpoint: string; id: string; secret: string }

export interface Run {
  exitCode: number;
  outOfMemory: boolean;
  seconds: number;
  /** The most the container held, its page cache included, and the most without it. */
  peakMiB: number;
  peakProcessMiB: number;
  calls: StatusCall[];
  /** Requests that are neither a status call nor a check for the asset. */
  unknownRequests: string[];
  health?: number;
  log: string;
}

/** `dir` receives the certificate of the S3 server. */
export async function startStand(settings: Record<string, string>, dir: string) {
  const config = unstable_readConfig({ config: path.join(ROOT, "wrangler.toml") });
  const container = config.containers?.find((c) => c.class_name === "ArchiveExtractorContainer");
  const type = container && "instance_type" in container ? container.instance_type : undefined;
  const limits = typeof type === "string" ? INSTANCES[type] : undefined;
  if (!container || !limits) throw new Error(`wrangler.toml gives the extractor the instance type ${JSON.stringify(type)}, which this test does not know`);

  const name = `extractor-image-${randomBytes(4).toString("hex")}`;
  const [image, network, s3] = [`${name}:test`, name, `${name}-s3`];
  const secret = randomBytes(20).toString("hex");
  const keys = { id: randomBytes(10).toString("hex"), secret: randomBytes(20).toString("hex") };
  const certificates = path.join(dir, "certificates");
  makeCertificate(certificates, s3);
  const calls: StatusCall[] = [];
  const unknownRequests: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const authorized = req.headers.authorization === `Bearer ${secret}`;
      const status = /^\/api\/internal\/jobs\/([^/]+)\/status$/.exec(req.url ?? "");
      if (req.method === "POST" && status) calls.push({ jobId: status[1], authorized, body: JSON.parse(Buffer.concat(chunks).toString()) });
      else if (req.method !== "GET" || !/^\/api\/internal\/assets\/[^/]+\/exists$/.test(req.url ?? "")) unknownRequests.push(`${req.method} ${req.url}`);
      res.writeHead(authorized ? 200 : 401, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await listen(server);
  const refusals: string[] = [];
  const refusing = https.createServer({ cert: readFileSync(path.join(certificates, "cert.pem")), key: readFileSync(path.join(certificates, "key.pem")) }, (req, res) => {
    refusals.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(401, { "Content-Type": "application/xml" }).end('<?xml version="1.0"?><Error><Code>Unauthorized</Code><Message>Unauthorized</Message></Error>');
  });
  await listen(refusing);
  // Passes everything on to the S3 server but the uploads of the files it is told to refuse. The signature covers the
  // host, so the headers go on as they came.
  let refused = (_file: string): boolean => false;
  let s3Port = 0;
  const partial = https.createServer({ cert: readFileSync(path.join(certificates, "cert.pem")), key: readFileSync(path.join(certificates, "key.pem")) }, (req, res) => {
    const file = /\/files\/([^?]+)/.exec(req.url ?? "")?.[1];
    if (file !== undefined && (req.method === "PUT" || req.method === "POST") && refused(decodeURIComponent(file))) {
      req.resume();
      req.on("end", () => res.writeHead(403, { "Content-Type": "application/xml" }).end('<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>'));
      return;
    }
    const forward = https.request({ host: "127.0.0.1", port: s3Port, method: req.method, path: req.url, headers: req.headers, rejectUnauthorized: false }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    forward.on("error", () => res.destroy());
    req.pipe(forward);
  });
  await listen(partial);

  const stop = async () => {
    for (const s of [server, refusing, partial]) {
      s.close();
      s.closeAllConnections();
    }
    const left = await docker("ps", "-aq", "--filter", `network=${network}`).catch(() => "");
    if (left) await docker("rm", "--force", "--volumes", ...left.split("\n"));
    await docker("network", "rm", network).catch(() => {});
    await docker("image", "rm", "--force", image).catch(() => {});
  };

  try {
    const dockerfile = path.resolve(ROOT, container.image!);
    execFileSync("docker", ["build", "--quiet", "--tag", image, "--file", dockerfile, path.resolve(ROOT, container.image_build_context ?? path.dirname(dockerfile))], { stdio: ["ignore", "ignore", "inherit"], timeout: 9 * 60_000 });
    await expectCertificates(image, path.join(dir, "certificates-of-the-image"));
    await docker("network", "create", network);
    await docker("run", "--detach", "--name", s3, "--network", network, "--publish", "127.0.0.1::7070", "--volume", "/data", "--volume", "/meta", "--volume", `${certificates}:/tls:ro`,
      "--env", `ROOT_ACCESS_KEY=${keys.id}`, "--env", `ROOT_SECRET_KEY=${keys.secret}`,
      s3Image(), "--port", ":7070", "--region", REGION, "--cert", "/tls/cert.pem", "--key", "/tls/key.pem", "posix", "--sidecar", "/meta", "/data");
    const endpoint = `https://${(await docker("port", s3, "7070/tcp")).split("\n")[0]}`;
    s3Port = Number(new URL(endpoint).port);
    await answers(endpoint, 30);

    const store: Store = { endpoint: `https://${s3}:7070`, ...keys };
    /** Everything a container is given comes out of the Worker's own code. */
    const environmentOf = async (params: ArchiveExtractorParams, { endpoint, id, secret: storeSecret }: Store) => {
      let given: Record<string, string> = {};
      const deps = buildDeps({
        ...config.vars, DB: {}, KV: {}, STORAGE: {}, ...settings,
        BASE_URL: `http://${HOST}:${(server.address() as AddressInfo).port}`, INTERNAL_API_SECRET: secret,
        R2_S3_ENDPOINT: endpoint, R2_ACCESS_KEY_ID: id, R2_SECRET_ACCESS_KEY: storeSecret,
        ARCHIVE_EXTRACTOR: {
          idFromName: (name: string) => name,
          get: () => ({ startExtraction: async (vars: Record<string, string>) => { given = vars; return "started"; } }),
        },
      } as unknown as Parameters<typeof buildDeps>[0], createArchiveCache());
      await deps.containers.launchArchiveExtractor(params);
      return Object.entries(given).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    };

    const client = new S3Client(parseS3Config({
      OBJECT_STORE_ENDPOINT: endpoint, OBJECT_STORE_ACCESS_KEY_ID: keys.id, OBJECT_STORE_SECRET_ACCESS_KEY: keys.secret,
      OBJECT_STORE_REGION: REGION, OBJECT_STORE_BUCKET: String(config.vars.R2_BUCKET_NAME ?? "reearth-serve"),
    })!);
    // A server of any other region than us-east-1 wants to hear its name here.
    const where = Buffer.from(`<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${REGION}</LocationConstraint></CreateBucketConfiguration>`);
    await client.sendForHeaders({ operation: "CreateBucket", method: "PUT", path: "bucket", headers: { "Content-Type": "application/xml", "Content-Length": String(where.byteLength) }, body: [where] });

    const extract = async (params: ArchiveExtractorParams, limitSeconds: number, from: Store = store): Promise<Run> => {
      const environment = await environmentOf(params, from);
      const [firstCall, firstUnknown, started] = [calls.length, unknownRequests.length, Date.now()];
      const id = await docker("run", "--detach", "--network", network, "--add-host", `${HOST}:host-gateway`, "--publish", "127.0.0.1::8080",
        "--volume", `${certificates}/cert.pem:/test-cert.pem:ro`, "--env", "SSL_CERT_FILE=/test-cert.pem",
        "--cpus", String(limits.cpus), "--memory", `${limits.memoryMiB}m`, "--memory-swap", `${limits.memoryMiB}m`,
        ...environment, image);
      let ended = false;
      const health = (async () => {
        const at = await docker("port", id, "8080/tcp").catch(() => "");
        for (; at && !ended; await sleep(100)) {
          const status = await fetch(`http://${at.split("\n")[0]}/health`).then((r) => r.status, () => undefined);
          if (status !== undefined) return status;
        }
      })();
      const exit = docker("wait", id).finally(() => { ended = true; });
      const memory = { peak: 0, process: 0 };
      while (!ended && Date.now() - started < limitSeconds * 1000) {
        measure(id, memory);
        await Promise.race([exit, sleep(100)]);
      }
      const seconds = (Date.now() - started) / 1000;
      if (!ended) await docker("kill", id);
      const exitCode = Number(await exit);
      const outOfMemory = (await docker("inspect", "--format", "{{.State.OOMKilled}}", id)) === "true";
      const { stdout, stderr } = await execute("docker", ["logs", id], { maxBuffer: 64 << 20 });
      const log = stdout + stderr;
      await docker("rm", "--volumes", id);
      if (seconds >= limitSeconds) throw new Error(`the extractor did not end within ${limitSeconds} seconds:\n${log.slice(-3000)}`);
      return {
        exitCode, outOfMemory, seconds, peakMiB: Math.round(memory.peak / 2 ** 20), peakProcessMiB: Math.round(memory.process / 2 ** 20),
        calls: calls.slice(firstCall), unknownRequests: unknownRequests.slice(firstUnknown), health: await health, log,
      };
    };
    return {
      storage: new S3FileStorage(client), limits, extract, stop, refusals,
      /** The store, without the files it cannot take. */
      without: (file: (name: string) => boolean): Store => {
        refused = file;
        return { ...store, endpoint: `https://${HOST}:${(partial.address() as AddressInfo).port}` };
      },
      /** The S3 server answers 403 to a wrong key. R2 answers 401 to one it does not know, and so does the second store. */
      refusedBy: {
        403: { ...store, secret: randomBytes(20).toString("hex") },
        401: { ...store, endpoint: `https://${HOST}:${(refusing.address() as AddressInfo).port}` },
      },
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

/** On every address: a container comes through the bridge of its network, not through loopback. */
const listen = (server: http.Server | https.Server) => new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));

function measure(id: string, memory: { peak: number; process: number }): void {
  const dir = `/sys/fs/cgroup/system.slice/docker-${id}.scope`;
  if (!existsSync(`${dir}/memory.peak`)) return;
  try {
    memory.peak = Math.max(memory.peak, Number(readFileSync(`${dir}/memory.peak`, "utf8")));
    memory.process = Math.max(memory.process, Number(/^anon (\d+)$/m.exec(readFileSync(`${dir}/memory.stat`, "utf8"))![1]));
  } catch {
    // The container ended between the two reads.
  }
}

/** The runs trust the certificate of the test instead of these, so an image that lost them would go unnoticed. */
async function expectCertificates(image: string, copy: string): Promise<void> {
  const id = await docker("create", image);
  try {
    await docker("cp", "--follow-link", `${id}:/etc/ssl/certs/ca-certificates.crt`, copy);
  } finally {
    await docker("rm", "--volumes", id);
  }
  if (!readFileSync(copy, "utf8").includes("BEGIN CERTIFICATE")) throw new Error("the image has no CA certificates");
}

/** Object storage is reached over TLS, because the extractor's client signs an upload in another way without it. */
function makeCertificate(dir: string, host: string): void {
  mkdirSync(dir);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=extractor-image-test",
    "-addext", `subjectAltName=DNS:${host},DNS:${HOST},IP:127.0.0.1`, "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")], { stdio: "ignore" });
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), readFileSync(path.join(dir, "cert.pem"), "utf8")]);
}

/** The server that `npm run test:s3` uses, so that its digest is pinned in one place. */
function s3Image(): string {
  const image = /^IMAGE="([^"]+@sha256:[0-9a-f]{64})"$/m.exec(readFileSync(path.join(ROOT, "scripts/with-s3-server.sh"), "utf8"));
  if (!image) throw new Error("scripts/with-s3-server.sh does not pin its S3 server by digest");
  return image[1];
}

async function answers(url: string, seconds: number): Promise<void> {
  for (const deadline = Date.now() + seconds * 1000; ; await sleep(250)) {
    // Any answer will do: an unsigned request is refused.
    if (await fetch(url).then(() => true, () => false)) return;
    if (Date.now() > deadline) throw new Error(`no answer from ${url} within ${seconds} seconds`);
  }
}
