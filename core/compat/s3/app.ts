import { Hono } from "hono";
import type { Deps } from "../../types";
import { noteRoute } from "../../request-log/log";
import { QuotaExceeded } from "../../usage/quota";
import type { SecretBox } from "../access-key";
import { browserCors } from "../cors";
import { authorizeBucket, objectLayer, type ObjectLayerDeps } from "../layer";
import { parseObjectKey } from "../model";
import { multipartUploads } from "../multipart";
import { authenticate, signedHostOf, type AuthenticatedRequest } from "./auth";
import { s3Error, s3ErrorOf, s3ErrorResponse, unsupported, type S3Error } from "./errors";
import { abortUpload, completeUpload, createUpload, listParts, uploadPart, uploadPartCopy } from "./multipart";
import { operationOf } from "./operation";
import { bodyless } from "./payload";
import { listObjects, readObject } from "./read";
import { uriDecode } from "./uri";
import { xmlResponse } from "./wire";
import { copyOnto, deleteObjects, putObject, type Target } from "./write";
import { s3Document } from "./xml";

export const DEFAULT_REGION = "us-east-1";

export type CompatS3Config = {
  /** The configured host, `host[:port]`. */
  host: string;
  region: string;
  secrets: SecretBox;
  /** How many keys one DeleteObjects may delete here. */
  deletesPerRequest: number;
};

export type S3Deps = ObjectLayerDeps & Pick<Deps, "credentialedOrigins">;

const EXPOSED_HEADERS = [
  "ETag", "Content-Length", "Content-Range", "Last-Modified", "x-amz-checksum-crc32", "x-amz-checksum-crc32c", "x-amz-checksum-crc64nvme",
  "x-amz-checksum-sha1", "x-amz-checksum-sha256",
];

const MAX_KEY_BYTES = 1024;

export function s3Origin(host: string, baseUrl: string): string {
  return `${new URL(baseUrl).protocol}//${host}`;
}

/** `/bucket/key`, each escape decoded once. A null key is the bucket itself. */
function pathOf(rawPath: string): { bucket: string; key: string | null } | null {
  const slash = rawPath.indexOf("/", 1);
  const bucket = uriDecode(rawPath.slice(1, slash === -1 ? undefined : slash));
  const key = slash === -1 ? "" : uriDecode(rawPath.slice(slash + 1));
  return bucket === null || key === null ? null : { bucket, key: key === "" ? null : key };
}

async function onBucket(deps: S3Deps, config: CompatS3Config, request: Request, auth: AuthenticatedRequest, bucket: string): Promise<Response | S3Error> {
  const operation = operationOf(request.method, false, auth);
  if (typeof operation !== "string") return operation;
  if (operation === "DeleteObjects") return deleteObjects(deps, request, auth, bucket, config.deletesPerRequest);
  const layer = objectLayer(deps, auth.service);
  const sent = bodyless(request, auth);
  if (sent) return sent;
  if (operation === "ListObjectsV2") return listObjects(layer, auth, bucket);
  const authorized = await authorizeBucket(deps, auth.service, bucket, "read_asset");
  if (!authorized.ok) return s3ErrorOf(authorized.error);
  if (operation === "HeadBucket") return new Response(null, { headers: { "x-amz-bucket-region": config.region, "Cache-Control": "no-store" } });
  // S3 names its first region with an empty element.
  const location = config.region === DEFAULT_REGION ? "" : config.region;
  return xmlResponse(s3Document("LocationConstraint", location));
}

async function onObject(deps: S3Deps, origin: string, request: Request, auth: AuthenticatedRequest, target: Target): Promise<Response | S3Error> {
  const operation = operationOf(request.method, true, auth);
  if (typeof operation !== "string") return operation;
  const layer = objectLayer(deps, auth.service);
  const uploads = multipartUploads(deps, auth.service, layer);
  switch (operation) {
    case "PutObject": return putObject(layer, request, auth, target);
    case "UploadPart": return uploadPart(uploads, request, auth, target);
    case "CompleteMultipartUpload": return completeUpload(deps, uploads, layer, request, auth, target, origin);
  }
  const sent = bodyless(request, auth);
  if (sent) return sent;
  switch (operation) {
    case "GetObject":
    case "HeadObject": return readObject(layer, request, auth, target.bucket, target.key);
    case "CopyObject": return copyOnto(layer, auth, target);
    case "CreateMultipartUpload": return createUpload(uploads, auth, target);
    case "UploadPartCopy": return uploadPartCopy(uploads, auth, target);
    case "ListParts": return listParts(uploads, auth, target);
    case "AbortMultipartUpload": return abortUpload(uploads, auth, target);
    case "DeleteObject": {
      if (auth.header("if-match") !== null) return unsupported("If-Match on a delete");
      const deleted = await layer.delete(target.bucket, target.key);
      return deleted.ok ? new Response(null, { status: 204 }) : s3ErrorOf(deleted.error);
    }
    default: return unsupported(operation);
  }
}

/** The S3 API on its own host (ADR-019 sections 3 to 5), path style only. */
export function s3App(deps: S3Deps, config: CompatS3Config, baseUrl: string) {
  const app = new Hono();
  const origin = s3Origin(config.host, baseUrl);
  const signedHost = signedHostOf(config.host, new URL(baseUrl).protocol);

  async function serve(request: Request): Promise<Response | S3Error> {
    const auth = await authenticate(request, { signedHost, region: config.region, keys: deps.compat.accessKeys, secrets: config.secrets, now: Date.now() });
    if (!auth.ok) return auth.error;
    const path = pathOf(new URL(request.url).pathname);
    if (!path) return s3Error("InvalidArgument", "The path is malformed.");
    if (path.bucket === "") return unsupported("operations on the service, such as listing buckets");
    if (path.key === null) return onBucket(deps, config, request, auth.value, path.bucket);
    const key = parseObjectKey(path.key);
    if (key) return onObject(deps, origin, request, auth.value, { bucket: path.bucket, key });
    return new TextEncoder().encode(path.key).length > MAX_KEY_BYTES ? s3Error("KeyTooLongError") : s3Error("InvalidArgument", "Invalid object key.");
  }

  app.onError((err, c) => {
    if (err instanceof QuotaExceeded) return s3ErrorResponse(s3Error("QuotaExceeded", `${err.message}.`), c.req.raw.method);
    console.error(err);
    return s3ErrorResponse(s3Error("InternalError"), c.req.raw.method);
  });
  app.use("*", noteRoute("s3"));
  app.use("*", browserCors(deps.credentialedOrigins, EXPOSED_HEADERS));
  app.options("*", (c) => c.body(null, 204));
  app.all("*", async (c) => {
    const answer = await serve(c.req.raw);
    return answer instanceof Response ? answer : s3ErrorResponse(answer, c.req.raw.method);
  });
  return app;
}
