// Which addresses the Node server accepts connections on, over real sockets.
import { once } from "node:events";
import { connect, createServer, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, test } from "vitest";
import type { ServerType } from "@hono/node-server";
import { buildNodeRuntime } from "./deps";
import { listen } from "./index";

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
