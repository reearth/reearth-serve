/**
 * An S3-compatible store in a process of its own, so that neither its CPU time
 * nor its memory counts as the server's. `x-virtual-size` stores an object of
 * zeros that takes no memory.
 */
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

interface Stored { data: Buffer | null; size: number; headers: Record<string, string>; etag: string }

const objects = new Map<string, Stored>();
const uploads = new Map<string, { key: string; headers: Record<string, string>; size: number }>();
const ZEROS = Buffer.alloc(256 * 1024);
let nextUpload = 0;

http.createServer((req, res) => {
  handle(req, res).catch((e: unknown) => {
    console.error(e);
    res.statusCode = 500;
    res.end();
  });
}).listen(0, "127.0.0.1", function (this: http.Server) {
  process.send!({ port: (this.address() as AddressInfo).port });
});

process.on("disconnect", () => process.exit(0));

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url!, "http://store");
  const [, , ...segments] = url.pathname.split("/");
  const key = decodeURIComponent(segments.join("/"));
  const query = url.searchParams;
  switch (req.method) {
    case "PUT": {
      if (query.has("partNumber")) {
        const upload = uploads.get(query.get("uploadId")!)!;
        upload.size += (await body(req, false)).size;
        return void res.writeHead(200, { ETag: '"part"' }).end();
      }
      const virtual = req.headers["x-virtual-size"];
      const got = await body(req, Number(req.headers["content-length"] ?? 0) <= 64 * 1024 * 1024);
      put(key, virtual ? { data: null, size: Number(virtual), md5: createHash("md5").update(key).digest("hex") } : got, kept(req.headers));
      return void res.writeHead(200, { ETag: objects.get(key)!.etag }).end();
    }
    case "POST": {
      if (query.has("uploads")) {
        const id = `upload-${nextUpload++}`;
        uploads.set(id, { key, headers: kept(req.headers), size: 0 });
        return void res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      const upload = uploads.get(query.get("uploadId")!)!;
      await body(req, false);
      put(upload.key, { data: null, size: upload.size || 1024, md5: "0".repeat(32) }, upload.headers);
      return void res.end("<CompleteMultipartUploadResult><ETag>x</ETag></CompleteMultipartUploadResult>");
    }
    case "DELETE":
      objects.delete(key);
      return void res.writeHead(204).end();
    case "GET":
    case "HEAD":
      if (query.has("list-type")) return list(query, res);
      return read(req, res, objects.get(key));
  }
}

function put(key: string, got: { data: Buffer | null; size: number; md5: string }, headers: Record<string, string>): void {
  objects.set(key, { data: got.data, size: got.size, headers, etag: `"${got.md5}"` });
}

function kept(headers: http.IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => /^(content-type|content-encoding|x-amz-meta-.*|x-amz-checksum-sha256)$/.test(name))) as Record<string, string>;
}

async function body(req: http.IncomingMessage, hold: boolean): Promise<{ data: Buffer | null; size: number; md5: string }> {
  const hash = createHash("md5");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.byteLength;
    if (hold) chunks.push(chunk);
  }
  return { data: hold ? Buffer.concat(chunks) : null, size, md5: hash.digest("hex") };
}

function read(req: http.IncomingMessage, res: http.ServerResponse, object: Stored | undefined): void {
  if (!object) return void res.writeHead(404).end(req.method === "HEAD" ? undefined : "<Error><Code>NoSuchKey</Code></Error>");
  const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  const first = match ? Number(match[1]) : 0;
  const last = match?.[2] ? Math.min(Number(match[2]), object.size - 1) : object.size - 1;
  if (match && first >= object.size) return void res.writeHead(416).end();
  res.writeHead(match ? 206 : 200, {
    ...object.headers, ETag: object.etag, "Content-Length": last - first + 1, "Last-Modified": new Date().toUTCString(),
    ...(match && { "Content-Range": `bytes ${first}-${last}/${object.size}` }),
  });
  if (req.method === "HEAD") return void res.end();
  if (object.data) return void res.end(object.data.subarray(first, last + 1));
  let left = last - first + 1;
  const more = () => {
    while (left > 0) {
      const chunk = ZEROS.subarray(0, Math.min(left, ZEROS.byteLength));
      left -= chunk.byteLength;
      if (!res.write(chunk)) return void res.once("drain", more);
    }
    res.end();
  };
  more();
}

function list(query: URLSearchParams, res: http.ServerResponse): void {
  const prefix = query.get("prefix") ?? "";
  const after = query.get("continuation-token") ?? "";
  const limit = Number(query.get("max-keys") ?? 1000);
  const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
  const page = keys.slice(0, limit);
  const more = keys.length > limit;
  res.end(`<ListBucketResult><EncodingType>url</EncodingType><IsTruncated>${more}</IsTruncated>` +
    (more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : "") +
    page.map((k) => `<Contents><Key>${encodeURIComponent(k)}</Key></Contents>`).join("") + "</ListBucketResult>");
}
