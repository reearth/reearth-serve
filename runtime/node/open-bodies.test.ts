import { EventEmitter, once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { serve, type HttpBindings } from "@hono/node-server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { S3Client } from "../../adapters/s3/client";
import { ACCESS_KEY_ID, fakeStore, SECRET } from "../../adapters/s3/fake-store";
import { S3FileStorage } from "../../adapters/s3/storage";
import { buildNodeRuntime } from "./deps";
import { createNodeHandler } from "./index";
import { OpenBodies } from "./open-bodies";

const SIZE = 8 * 1024 * 1024;
const NEVER_MS = 600_000;
const POLL = { timeout: 15_000 };

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** The runtime over a store that sends the start of a large file and then waits for its reader. */
async function start({ beforeAnswer }: { beforeAnswer?: () => Promise<unknown> } = {}) {
  const store = await fakeStore(async (req, res) => {
    if (req.method === "PUT") return void req.resume().on("end", () => res.writeHead(200, { ETag: '"e"' }).end());
    await beforeAnswer?.();
    const gzip = req.url?.endsWith(".txt");
    res.writeHead(200, { "Content-Length": SIZE, ETag: '"e"', ...(gzip && { "Content-Encoding": "gzip" }) });
    res.write(gzip ? gzipSync(Buffer.alloc(100_000)).subarray(0, 64) : Buffer.alloc(1024));
  });
  const runtime = buildNodeRuntime({
    BASE_URL: "http://localhost",
    SITE_HOST_SUFFIX: ".localhost",
    SITE_REGISTRABLE_DOMAIN: "localhost",
    SITE_DOMAIN_IS_PUBLIC_SUFFIX: "true",
    ANONYMOUS_UPLOAD_ENABLED: "true",
    OBJECT_STORE_ENDPOINT: store.config.endpoint,
    OBJECT_STORE_ACCESS_KEY_ID: ACCESS_KEY_ID,
    OBJECT_STORE_SECRET_ACCESS_KEY: SECRET,
    OBJECT_STORE_BUCKET: "bkt",
  });
  // The adapter must not give the connection up by itself during the test.
  const storage = new S3FileStorage(new S3Client(store.config, { idleMs: NEVER_MS }));
  const handler = createNodeHandler({ ...runtime, deps: { ...runtime.deps, storage } });
  const server = serve({ fetch: (request, env) => handler(request, env as HttpBindings), port: 0, hostname: "127.0.0.1" }) as http.Server;
  servers.push(server);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  const request = (method: string, path: string, headers: http.OutgoingHttpHeaders = {}) =>
    http.request({ port, host: "127.0.0.1", method, path, agent: false, headers: { Host: "localhost", ...headers } });
  const upload = async (filename: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/assets`, {
      method: "POST",
      headers: { Host: "localhost", "X-Filename": filename, ...headers },
      body: headers["Content-Encoding"] === "gzip" ? gzipSync("x") : "x",
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { asset: { id: string } }).asset.id;
  };
  return { server, store, request, upload };
}

async function answered(request: http.ClientRequest): Promise<http.IncomingMessage> {
  const [response] = await once(request.end(), "response");
  return response;
}

describe("a stored file nobody will read gives its store connection back", { timeout: 30_000 }, () => {
  test.each([
    { name: "HEAD", filename: "a.bin", length: SIZE },
    { name: "HEAD of a file stored as gzip", filename: "a.txt", length: 100_000, headers: { "Content-Encoding": "gzip", "X-Original-Size": "100000" } },
    { name: "HEAD on a site host", filename: "a.bin", length: SIZE, site: true },
  ])("$name", async ({ filename, length, headers, site }) => {
    const { store, request, upload } = await start();
    const id = await upload(filename, headers);

    const head = site
      ? request("HEAD", `/${filename}`, { Host: `${id}.localhost` })
      : request("HEAD", `/files/${id}/${filename}`);
    const response = await answered(head);
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({ "content-length": String(length), "accept-ranges": "bytes" });
    expect(store.requests.map((r) => r.method)).toEqual(["PUT", "GET"]);
    await expect.poll(store.openConnections, POLL).toBe(0);
  });

  test("a client that leaves before the response is ready", async () => {
    const events = new EventEmitter();
    const asked = once(events, "asked");
    const left = once(events, "left");
    const { server, store, request, upload } = await start({
      beforeAnswer: () => {
        events.emit("asked");
        return left;
      },
    });
    const id = await upload("a.bin");

    server.once("connection", (socket) => socket.once("close", () => events.emit("left")));
    const get = request("GET", `/files/${id}/a.bin`).on("error", () => {});
    get.end();
    await asked;
    get.destroy();
    await left;
    await expect.poll(store.openConnections, POLL).toBe(0);
  });

  test("a client that leaves in the middle of the body", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { store, request, upload } = await start();
    const id = await upload("a.bin");

    const response = await answered(request("GET", `/files/${id}/a.bin`));
    await once(response, "data");
    expect(await store.openConnections()).toBe(1);
    response.on("error", () => {}).destroy();
    await expect.poll(store.openConnections, POLL).toBe(0);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });
});

test("a read after its request has ended is an error, not the end of the file", async () => {
  const storage = new MemoryFileStorage();
  await storage.put("a", new Blob(["abc"]).stream(), "text/plain", 3);
  const bodies = new OpenBodies();
  const file = await bodies.during(() => OpenBodies.recordedBy(storage).get("a"));
  bodies.release();
  await expect(new Response(file!.body).text()).rejects.toThrow("given up");
});
