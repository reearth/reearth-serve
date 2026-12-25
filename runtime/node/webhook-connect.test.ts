import { execFileSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { createServer as createTcp, getDefaultAutoSelectFamilyAttemptTimeout, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseWebhookUrl } from "../../core/webhook/target";
import { NodeWebhookTransport } from "./webhook-transport";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const HOST = "hooks.example.com";
const TARGET = parseWebhookUrl(`https://${HOST}/hook`)!;
const REQUEST = { headers: { "webhook-id": "whd_1" }, body: "{}" };
const dir = mkdtempSync(join(tmpdir(), "webhook-review-"));
let ca: string;
let server: Server;
let port: number;
let answer: (res: ServerResponse, socket: Socket) => void = (res) => { res.end("ok"); };

beforeAll(async () => {
  writeFileSync(join(dir, "conf"), [
    "[req]", "distinguished_name = dn", "x509_extensions = ext", "prompt = no", "[dn]", `CN = ${HOST}`,
    "[ext]", `subjectAltName = DNS:${HOST}`, "basicConstraints = critical, CA:TRUE", "",
  ].join("\n"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", join(dir, "conf"),
    "-keyout", join(dir, "key"), "-out", join(dir, "cert")], { stdio: "ignore" });
  ca = readFileSync(join(dir, "cert"), "utf8");
  server = createServer({ key: readFileSync(join(dir, "key")), cert: ca }, (req, res) => answer(res, req.socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true });
});

const transport = (addresses: string[], at = port, timeoutMs = 8000) =>
  new NodeWebhookTransport({ resolve: async () => addresses }, new Set([HOST]), { testServer: { ca, port: at, timeoutMs } });

test("with several addresses every connection attempt goes to a checked one", async () => {
  const attempts: string[] = [];
  const watch = (message: unknown) => {
    (message as { socket: Socket }).socket.on("connectionAttempt", (ip: string) => attempts.push(ip));
  };
  subscribe("net.client.socket", watch);
  try {
    expect(await transport(["::1", "127.0.0.1"]).send(TARGET, REQUEST)).toEqual({ status: 200, retryAfter: null });
    expect(await transport(["127.0.0.1"]).send(TARGET, REQUEST)).toEqual({ status: 200, retryAfter: null });
  } finally {
    unsubscribe("net.client.socket", watch);
  }
  expect(attempts).toEqual(["::1", "127.0.0.1", "127.0.0.1"]);
});

test("proxy settings of the process are not used", async () => {
  const seen: string[] = [];
  const proxy = createTcp((socket) => { seen.push("connected"); socket.destroy(); });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  Object.assign(process.env, { HTTPS_PROXY: url, https_proxy: url, NODE_USE_ENV_PROXY: "1" });
  try {
    expect(await transport(["127.0.0.1"]).send(TARGET, REQUEST)).toEqual({ status: 200, retryAfter: null });
  } finally {
    for (const name of ["HTTPS_PROXY", "https_proxy", "NODE_USE_ENV_PROXY"]) delete process.env[name];
    proxy.close();
  }
  expect(seen).toEqual([]);
});

test("endless headers and endless interim answers end", async () => {
  answer = (_res, socket) => {
    socket.write("HTTP/1.1 200 OK\r\n");
    const timer = setInterval(() => socket.write(`x-a: ${"a".repeat(1000)}\r\n`), 1);
    socket.on("close", () => clearInterval(timer));
    socket.on("error", () => {});
  };
  expect(await transport(["127.0.0.1"], port, 3000).send(TARGET, REQUEST)).toEqual({ error: "connection" });
  answer = (_res, socket) => {
    const timer = setInterval(() => socket.write("HTTP/1.1 103 Early Hints\r\nlink: a\r\n\r\n"), 1);
    socket.on("close", () => clearInterval(timer));
    socket.on("error", () => {});
  };
  expect(await transport(["127.0.0.1"], port, 1000).send(TARGET, REQUEST)).toEqual({ error: "timeout" });
  answer = (res) => { res.end("ok"); };
});

/**
 * Holds the event loop past the per-address limit as the first attempt starts,
 * so the attempt looks to Node like one to a receiver that far away.
 */
async function slowFirstConnect(addresses: string[]) {
  const limit = getDefaultAutoSelectFamilyAttemptTimeout();
  const attempts: string[] = [];
  const watch = (message: unknown) => {
    (message as { socket: Socket }).socket.on("connectionAttempt", (ip: string) => {
      // Once the limit is armed, and before the event loop can see the connection.
      if (attempts.push(ip) === 1) process.nextTick(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, limit + 100));
    });
  };
  subscribe("net.client.socket", watch);
  try {
    return { outcome: await transport(addresses).send(TARGET, REQUEST), attempts, limit };
  } finally {
    unsubscribe("net.client.socket", watch);
  }
}

test("a receiver that is slow to connect is reached when it has one address", async () => {
  expect(await slowFirstConnect(["127.0.0.1"])).toMatchObject({ outcome: { status: 200, retryAfter: null } });
});

test("the same receiver is reached when it also has an IPv6 address that this machine cannot reach", async () => {
  expect(await slowFirstConnect(["127.0.0.1", "::1"])).toMatchObject({ outcome: { status: 200, retryAfter: null } });
});
