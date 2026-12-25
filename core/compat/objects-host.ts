import type { CompatHost } from "./hosts";
import type { UpstreamHit } from "./fallback";
import type { ObjectReader, UnauthorizedLookup } from "./layer";
import type { MountedEntry } from "./mounts";
import { parseBucketName, parseObjectKey, type BucketName, type ObjectKey } from "./model";
import { TOKEN_QUERY } from "../access/request";
import { SITE_PREVIEW_HEADER } from "../site/middleware";
import { missingObjectResponse } from "../file/missing-object";

export type ObjectsHost = Extract<CompatHost, { kind: "objects-path-style" | "objects-virtual-host" | "objects-no-bucket" }>;

export function objectsHost(
  reader: ObjectReader,
  deliver: (request: Request, entry: MountedEntry | null) => Response | Promise<Response>,
  deliverUpstream: (request: Request, hit: UpstreamHit) => Promise<Response>,
) {
  return async (host: ObjectsHost, request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed();
    const url = new URL(request.url);
    const target = targetOf(host, url.pathname);
    if (!target) return missingObjectResponse();
    const found = await reader.locate(target.bucket, target.key);
    const res = await deliver(filesRequest(request, url, found), found.entry);
    if (res.status !== 404) return res;
    await res.body?.cancel().catch(() => {});
    const upstream = await reader.locateUpstream(target.bucket, target.key);
    if (!upstream.ok) return unavailable();
    return upstream.value ? deliverUpstream(request, upstream.value) : missingObjectResponse();
  };
}

function targetOf(host: ObjectsHost, rawPath: string): { bucket: BucketName; key: ObjectKey } | null {
  if (host.kind === "objects-no-bucket") return null;
  let path: string;
  try {
    path = decodeURIComponent(rawPath).slice(1);
  } catch {
    return null;
  }
  if (host.kind === "objects-virtual-host") {
    const key = parseObjectKey(path);
    return key && { bucket: host.bucket, key };
  }
  const slash = path.indexOf("/");
  const bucket = slash > 0 && parseBucketName(path.slice(0, slash));
  const key = bucket && parseObjectKey(path.slice(slash + 1));
  return bucket && key ? { bucket, key } : null;
}

function filesRequest(request: Request, url: URL, { assetId }: UnauthorizedLookup): Request {
  const files = new URL(`/files/${encodeURIComponent(assetId)}`, url);
  for (const token of url.searchParams.getAll(TOKEN_QUERY)) files.searchParams.append(TOKEN_QUERY, token);
  const headers = new Headers(request.headers);
  headers.delete(SITE_PREVIEW_HEADER);
  return new Request(files, { method: request.method, headers });
}

function unavailable(): Response {
  return Response.json({ error: "The object's store did not answer" }, {
    status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "1", "X-Content-Type-Options": "nosniff" },
  });
}

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "Method not allowed" }), {
    status: 405,
    headers: { Allow: "GET, HEAD", "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
