import { connect, type ClientHttp2Session } from "node:http2";
import { buffer } from "node:stream/consumers";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ServerType } from "@hono/node-server";
import { buildNodeRuntime } from "./deps";
import { listen } from "./index";

let server: ServerType;
let session: ClientHttp2Session;

beforeEach(async () => {
  [server] = listen(buildNodeRuntime({
    PORT: "18931", HTTP2: "true", BASE_URL: "https://serve.example.com",
    SITE_HOST_SUFFIX: ".sites.example.net", SITE_REGISTRABLE_DOMAIN: "example.net",
    ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true",
  }), () => {});
  if (!server.listening) await once(server, "listening");
  session = connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
afterEach(() => {
  session.destroy();
  server.close();
});

async function send(host: string, path: string, method = "GET", headers = {}, body?: Buffer): Promise<{ status: number; body: Buffer }> {
  const stream = session.request({ ":method": method, ":path": path, ":authority": host, ...headers });
  stream.end(body);
  const [answer] = await once(stream, "response");
  return { status: answer[":status"], body: await buffer(stream) };
}

test("a file goes in and out over HTTP/2, and the host still tells the API from a site", async () => {
  const content = Buffer.alloc(3_000_000, "serve");
  const upload = await send("serve.example.com", "/api/v1/assets", "POST", { "content-type": "text/plain", "content-length": content.length, "x-filename": "a.txt" }, content);
  expect(upload.status).toBe(201);
  const { asset } = JSON.parse(upload.body.toString());
  const download = await send("serve.example.com", `/files/${asset.id}/a.txt`);
  expect(download.status).toBe(200);
  expect(download.body.equals(content)).toBe(true);
  expect((await send("unknown.sites.example.net", "/api/v1/health")).status).toBe(404);
});

test("HTTP2=true needs a server that others can reach", () => {
  expect(() => buildNodeRuntime({ HTTP2: "true", ANONYMOUS_UPLOAD_ENABLED: "true" })).toThrow(/HTTP2/);
});
