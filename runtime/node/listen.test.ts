// Which addresses the Node server accepts connections on, over real sockets.
import { once } from "node:events";
import http from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, test } from "vitest";
import type { ServerType } from "@hono/node-server";
import { buildNodeRuntime, openNodeRuntime } from "./deps";
import { listen } from "./index";
import { PLAIN_NODE } from "./platform";

const addresses = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
const external = addresses.find((a) => a.family === "IPv4" && !a.internal)?.address;
const hasIpv6Loopback = addresses.some((a) => a.address === "::1");

let servers: ServerType[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => {
    const closed = new Promise((resolve) => server.close(resolve));
    if ("closeAllConnections" in server) server.closeAllConnections();
    return closed;
  }));
  servers = [];
});

async function freePort(): Promise<number> {
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

async function start(env: Record<string, string>): Promise<number> {
  const port = await freePort();
  servers = listen(buildNodeRuntime({ PORT: String(port), ...env }), () => {});
  // Settled, not all: the ::1 server fails on a machine without IPv6 loopback.
  await Promise.allSettled(servers.map((server) => server.listening || once(server, "listening")));
  return port;
}

/**
 * "connected", or the code the TCP connection failed with. No request is sent:
 * a host firewall may accept the connection and still withhold it from Node.
 */
async function connection(host: string, port: number): Promise<string | undefined> {
  const socket = connect({ host, port });
  try {
    await once(socket, "connect");
    return "connected";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code;
  } finally {
    socket.destroy();
  }
}

async function health(host: string, port: number): Promise<number> {
  const response = await fetch(`http://${host}:${port}/api/v1/health`);
  await response.arrayBuffer();
  return response.status;
}

describe("the Node server's listen address", () => {
  test.skipIf(!external)("anonymous upload without the production opt-in refuses a non-loopback connection", async () => {
    const port = await start({ ANONYMOUS_UPLOAD_ENABLED: "true" });
    expect(await connection(external!, port)).toBe("ECONNREFUSED");
  });

  test("anonymous upload without the production opt-in answers on localhost", async () => {
    const port = await start({ ANONYMOUS_UPLOAD_ENABLED: "true" });
    expect(await health("localhost", port)).toBe(200);
    expect(await health("127.0.0.1", port)).toBe(200);
  });

  test.skipIf(!hasIpv6Loopback)("anonymous upload without the production opt-in answers on ::1", async () => {
    const port = await start({ ANONYMOUS_UPLOAD_ENABLED: "true" });
    expect(await health("[::1]", port)).toBe(200);
  });

  test.skipIf(!external).each([
    ["anonymous upload off", {}],
    ["both settings", { ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true" }],
  ])("%s keeps accepting non-loopback connections", async (_, env) => {
    const port = await start(env);
    expect(await connection(external!, port)).toBe("connected");
  });
});

test("a proxy may keep a connection idle for five minutes", async () => {
  const port = await start({ ANONYMOUS_UPLOAD_ENABLED: "true" });
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
  await response.arrayBuffer();
  expect(Number(/timeout=(\d+)/.exec(response.headers.get("Keep-Alive") ?? "")?.[1])).toBeGreaterThan(300);
});

test("the server waits for a database that starts later, and only as long as it is told", async () => {
  const port = await freePort();
  const env = { DATABASE_URL: `http://127.0.0.1:${port}` };
  await expect(openNodeRuntime(env)).rejects.toThrow("the database is unavailable");

  let asked = false;
  const database = http.createServer((_, response) => {
    asked = true;
    // Not a database after all, so the wait ends in vain.
    response.writeHead(400).end();
  });
  setTimeout(() => database.listen(port, "127.0.0.1"), 1000);
  await expect(openNodeRuntime(env, PLAIN_NODE, 3000)).rejects.toThrow("HTTP 400");
  expect(asked).toBe(true);
  database.close();
}, 20_000);
