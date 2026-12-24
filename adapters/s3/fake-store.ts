import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach } from "vitest";
import { S3Client, type S3ClientOptions } from "./client";
import { parseS3Config, type S3Config } from "./config";

export const ACCESS_KEY_ID = "test-key-id";
export const SECRET = "test-secret-key";

export type ReceivedRequest = { method: string; url: string; headers: http.IncomingHttpHeaders };
export type FakeStore = { client: S3Client; config: S3Config; requests: ReceivedRequest[]; openConnections(): Promise<number> };

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

/** A local HTTP server for the faults a real store does not produce on demand. */
export async function fakeStore(respond: http.RequestListener, options: S3ClientOptions = {}): Promise<FakeStore> {
  const requests: ReceivedRequest[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    respond(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const config = parseS3Config({
    OBJECT_STORE_ENDPOINT: `http://127.0.0.1:${port}`,
    OBJECT_STORE_ACCESS_KEY_ID: ACCESS_KEY_ID,
    OBJECT_STORE_SECRET_ACCESS_KEY: SECRET,
    OBJECT_STORE_BUCKET: "bkt",
  });
  if (!config) throw new Error("the test configuration is empty");
  return {
    config,
    client: new S3Client(config, { retryDelaysMs: [1, 1], ...options }),
    requests,
    openConnections: () =>
      new Promise((resolve, reject) => server.getConnections((e, count) => (e ? reject(e) : resolve(count)))),
  };
}

export function errorXml(code: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>it broke</Message></Error>`;
}
