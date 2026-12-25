import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { upstreamsOf, type UpstreamTimeouts } from "../../core/compat/upstream-client";
import { parseUpstreams } from "../../core/compat/upstream";
import { rawFetch } from "../../runtime/node/raw-fetch";

export type UpstreamBody = { bytes: Buffer; headers?: http.OutgoingHttpHeaders; modified?: Date };

type Reply = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** An S3-shaped store on localhost, which answers from `objects` unless `hostile` takes the request. */
export async function upstreamServer() {
  const objects = new Map<string, UpstreamBody>();
  const requests: { method: string; path: string; headers: http.IncomingHttpHeaders }[] = [];
  const state: { hostile: Reply | null } = { hostile: null };

  const server = http.createServer((req, res) => {
    requests.push({ method: req.method!, path: req.url!, headers: req.headers });
    if (state.hostile) return state.hostile(req, res);
    honest(req, res);
  });

  function honest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const object = objects.get(decodeURIComponent(req.url!));
    if (!object) return void res.writeHead(404, { "Content-Type": "application/xml" }).end(req.method === "HEAD" ? undefined : "<Error/>");
    const { bytes } = object;
    const headers = headersOf(object);
    if (req.headers["if-match"] !== undefined && req.headers["if-match"] !== headers.ETag) return void res.writeHead(412).end();
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    const part = range ? bytes.subarray(Number(range[1]), Number(range[2]) + 1) : bytes;
    res.writeHead(range ? 206 : 200, {
      ...headers, "Content-Length": part.length, ...(range && { "Content-Range": `bytes ${range[1]}-${range[2]}/${bytes.length}` }),
    });
    res.end(req.method === "HEAD" ? undefined : part);
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin, objects, requests, honest,
    put(key: string, body: string | Buffer, over: Omit<UpstreamBody, "bytes"> = {}) {
      objects.set(`/old/${key}`, { bytes: Buffer.from(body), ...over });
    },
    be(hostile: Reply | null) {
      state.hostile = hostile;
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
    upstreams: ({ maxImportBytes = 1024 * 1024, timeouts, projectId = "p1" }: { maxImportBytes?: number; timeouts?: UpstreamTimeouts; projectId?: string } = {}) =>
      upstreamsOf(parseUpstreams(JSON.stringify({
        old: { endpoint: origin, region: "auto", bucket: "old", accessKeyId: "AK", secretAccessKey: "upstream-secret", projectId },
      }))!, rawFetch, maxImportBytes, timeouts),
  };
}

export type UpstreamServer = Awaited<ReturnType<typeof upstreamServer>>;

export function headersOf({ bytes, headers, modified = new Date("2025-01-02T03:04:05Z") }: UpstreamBody): http.OutgoingHttpHeaders {
  return {
    "Content-Type": "text/plain", "Last-Modified": modified.toUTCString(), ETag: `"${createHash("md5").update(bytes).digest("hex")}"`,
    "Content-Length": bytes.length, ...headers,
  };
}
