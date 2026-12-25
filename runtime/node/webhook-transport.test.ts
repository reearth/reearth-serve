import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { parseWebhookUrl, type WebhookTarget } from "../../core/webhook/target";
import type { AddressResolver } from "../../core/webhook/transport";
import { NodeWebhookTransport, SystemAddressResolver } from "./webhook-transport";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const HOST = "hooks.example.com";
const target = (url: string): WebhookTarget => parseWebhookUrl(url)!;
const REQUEST = { headers: { "webhook-id": "whd_1" }, body: '{"é":1}' };

type Seen = { method?: string; url?: string; headers: IncomingMessage["headers"]; body: string; servername: string | false | undefined };

let server: Server;
let ca: string;
let port: number;
let seen: Seen[];
let answer: (req: IncomingMessage, res: ServerResponse) => void;

function selfSigned(name: string): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "webhook-tls-"));
  try {
    writeFileSync(join(dir, "conf"), [
      "[req]", "distinguished_name = dn", "x509_extensions = ext", "prompt = no", "[dn]", `CN = ${name}`,
      "[ext]", `subjectAltName = DNS:${name}`, "basicConstraints = critical, CA:TRUE", "",
    ].join("\n"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", join(dir, "conf"), "-keyout", join(dir, "key"), "-out", join(dir, "cert"),
    ], { stdio: "ignore" });
    return { key: readFileSync(join(dir, "key"), "utf8"), cert: readFileSync(join(dir, "cert"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

beforeAll(async () => {
  const { key, cert } = selfSigned(HOST);
  ca = cert;
  server = createServer({ key, cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const { servername } = req.socket as unknown as { servername: Seen["servername"] };
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8"), servername });
      answer(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen = [];
  answer = (_req, res) => { res.end("ok"); };
});

const resolvesTo = (...addresses: string[]): AddressResolver => ({ resolve: async () => addresses });

function transport({ resolver = resolvesTo("127.0.0.1"), allowed = [HOST], trusted = true, timeoutMs = 2000 }: {
  resolver?: AddressResolver; allowed?: string[]; trusted?: boolean; timeoutMs?: number;
} = {}) {
  return new NodeWebhookTransport(resolver, new Set(allowed), { testServer: { ca: trusted ? ca : selfSigned("other.example.com").cert, port, timeoutMs } });
}

describe("NodeWebhookTransport", () => {
  test("posts the body with fixed headers, and the host name for TLS", async () => {
    const outcome = await transport().send(target(`https://${HOST}/hook?token=1`), REQUEST);
    expect(outcome).toEqual({ status: 200, retryAfter: null });
    expect(seen).toMatchObject([{ method: "POST", url: "/hook?token=1", body: REQUEST.body, servername: HOST }]);
    expect(seen[0].headers).toEqual({
      host: `${HOST}:${port}`, connection: "close", "content-type": "application/json", "user-agent": "Serve-Webhooks/1",
      "content-length": String(Buffer.byteLength(REQUEST.body)), "webhook-id": "whd_1",
    });
  });

  test("a redirect is reported and not followed", async () => {
    answer = (_req, res) => { res.writeHead(307, { location: `https://${HOST}:${port}/elsewhere` }).end(); };
    expect(await transport().send(target(`https://${HOST}/hook`), REQUEST)).toEqual({ status: 307, retryAfter: null });
    expect(seen.map((s) => s.url)).toEqual(["/hook"]);
  });

  test("Retry-After is the only response header that is passed on", async () => {
    answer = (_req, res) => { res.writeHead(503, { "retry-after": "120", "x-secret": "internal" }).end("internal"); };
    expect(await transport().send(target(`https://${HOST}/`), REQUEST)).toEqual({ status: 503, retryAfter: "120" });
  });

  test("a body that never ends stops at the time limit", async () => {
    answer = (_req, res) => {
      res.write("a");
      const timer = setInterval(() => res.write("a"), 20);
      res.on("close", () => clearInterval(timer));
    };
    const startedAt = Date.now();
    expect(await transport({ timeoutMs: 300 }).send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "timeout" });
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  test("no answer at all stops at the time limit, and so does an address lookup that hangs", async () => {
    answer = () => {};
    expect(await transport({ timeoutMs: 200 }).send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "timeout" });
    const hanging = transport({ timeoutMs: 200, resolver: { resolve: () => new Promise(() => {}) } });
    expect(await hanging.send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "dns" });
    expect(await hanging.checkAddress(target(`https://${HOST}/`))).toBe("dns");
  });

  test("a huge body is cut off after a small part of it", async () => {
    let written = 0;
    const closed = new Promise<void>((resolve) => {
      answer = (_req, res) => {
        const chunk = Buffer.alloc(64 * 1024);
        const pump = () => {
          while (!res.destroyed && written < 1024 ** 3) {
            written += chunk.length;
            if (!res.write(chunk)) return void res.once("drain", pump);
          }
        };
        res.on("close", resolve);
        pump();
      };
    });
    expect(await transport().send(target(`https://${HOST}/`), REQUEST)).toEqual({ status: 200, retryAfter: null });
    await closed;
    expect(written).toBeLessThan(32 * 1024 ** 2);
  });

  test("a connection that is reset is a connection error, before and after the headers", async () => {
    answer = (req) => { req.socket.destroy(); };
    expect(await transport().send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "connection" });
    answer = (req, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("a", () => req.socket.destroy());
    };
    expect(await transport().send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "connection" });
  });

  test("a protocol switch is not an answer", async () => {
    answer = (req) => { req.socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n"); };
    expect(await transport().send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "connection" });
  });

  test("a certificate that is not trusted, or is for another name, sends nothing", async () => {
    expect(await transport({ trusted: false }).send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "tls" });
    const other = transport({ allowed: ["other.example.com"] });
    expect(await other.send(target("https://other.example.com/"), REQUEST)).toEqual({ error: "tls" });
    expect(seen).toEqual([]);
  });

  test("certificates are checked even when the process is told not to", async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      expect(await transport({ trusted: false }).send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "tls" });
    } finally {
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    }
  });

  test("a host with any address that is not public is refused before a connection is made", async () => {
    for (const addresses of [["127.0.0.1"], ["8.8.8.8", "127.0.0.1"], ["2606:4700::1111", "::ffff:127.0.0.1"], ["not an address"]]) {
      const t = transport({ allowed: [], resolver: resolvesTo(...addresses) });
      expect(await t.send(target(`https://${HOST}/`), REQUEST), addresses.join()).toEqual({ error: "refused_address" });
      expect(await t.checkAddress(target(`https://${HOST}/`))).toBe("refused_address");
    }
    expect(seen).toEqual([]);
  });

  test("a name with no address is refused like an internal one, and a failed lookup is a DNS failure", async () => {
    expect(await transport({ resolver: resolvesTo() }).send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "refused_address" });
    const broken = transport({ resolver: { resolve: async () => { throw new Error("SERVFAIL"); } } });
    expect(await broken.send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "dns" });
    expect(await broken.checkAddress(target(`https://${HOST}/`))).toBe("dns");
  });

  test("the connection goes to the address that was checked, and the name is resolved once", async () => {
    let lookups = 0;
    const changing: AddressResolver = { resolve: async () => (++lookups === 1 ? ["127.0.0.1"] : ["192.0.2.1"]) };
    expect(await transport({ resolver: changing }).send(target(`https://${HOST}/`), REQUEST)).toEqual({ status: 200, retryAfter: null });
    expect(lookups).toBe(1);
  });
});

test("the system resolver finds this machine, and the transport refuses it", async () => {
  const addresses = await new SystemAddressResolver(new Set(["localhost"])).resolve("localhost", AbortSignal.timeout(5000));
  expect(addresses).toContain("127.0.0.1");
  const t = transport({ allowed: [], resolver: { resolve: () => new SystemAddressResolver(new Set(["localhost"])).resolve("localhost", AbortSignal.timeout(5000)) } });
  expect(await t.send(target(`https://${HOST}/`), REQUEST)).toEqual({ error: "refused_address" });
});
