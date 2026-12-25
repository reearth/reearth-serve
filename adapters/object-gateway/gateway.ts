import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { grantAllows, hasEnded, type RunGrant, type RunGrantCodec } from "../../core/container/grant";
import { requireObjectPath, type ObjectPath, type S3Client } from "../s3/client";
import { S3Error } from "../s3/error";
import { abortUpload, completeUpload, createUpload } from "../s3/multipart";
import { readOriginalSize } from "../original-size";
import { contentHeaders } from "../s3/presigned";
import { ORIGINAL_SIZE_HEADER } from "../s3/storage";
import { SizedBody } from "../s3/sized-body";
import { S3FileStorage } from "../s3/storage";
import { completedParts } from "../s3/xml";
import { ACTIONS, parseKey, parseOperation, parseRange, type Operation } from "./operation";
import { denied, invalid, Refusal } from "./refusal";
import { RunQuotas } from "./quota";
import type { RunLookup } from "./runs";
import { isEmptyPayload, parseSignedRequest, verifiedBody, type PayloadHash } from "./sigv4";

export const GATEWAY_PATH = "/internal/object-store";
/** The one bucket a container sees. The name of the real one is not its business. */
export const GATEWAY_BUCKET = "files";

const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;
/** 10,000 parts, each with a number and an ETag. */
const MAX_PART_LIST_BYTES = 2 * 1024 * 1024;

export type ObjectGatewayOptions = {
  client: S3Client;
  grants: RunGrantCodec;
  runs: RunLookup;
  /** The shared secret, from which the key that seals upload IDs is derived. */
  secret: string;
  /**
   * Containers reach the gateway over TLS, so a body may be left unsigned.
   * Taken from configuration, never from a request header.
   */
  overTls: boolean;
  now?: () => number;
};

type Call = { grant: RunGrant; key: string; path: ObjectPath; headers: Headers; body: ReadableStream<Uint8Array> | null; payloadHash: PayloadHash };

/**
 * The part of the S3 API the containers use, for runs that hold a grant.
 *
 * A container never gets a key of the real store. It signs with a key pair that
 * is worth nothing elsewhere, and the gateway repeats the call on the store when
 * the grant allows it.
 */
export class ObjectGateway {
  readonly #options: ObjectGatewayOptions;
  readonly #storage: S3FileStorage;
  readonly #uploadIdKey: Buffer;
  readonly #now: () => number;
  readonly #quotas: RunQuotas;

  constructor(options: ObjectGatewayOptions) {
    this.#options = options;
    this.#storage = new S3FileStorage(options.client);
    this.#uploadIdKey = Buffer.from(hkdfSync("sha256", options.secret, "", "reearth-serve/object-gateway/v1/upload-id", 32));
    this.#now = options.now ?? Date.now;
    this.#quotas = new RunQuotas(async (key) => (await this.#storage.head(key))?.size ?? 0, this.#now);
  }

  /** `target` is the request target as received, before any URL parsing. */
  async handle(request: Request, target: string): Promise<Response> {
    const { method } = request;
    try {
      return await this.#answer(request, target);
    } catch (e) {
      const refusal = asRefusal(e);
      const response = refusal.toResponse(method);
      // What is left of a refused body is not worth reading.
      if (request.body) response.headers.set("Connection", "close");
      return response;
    }
  }

  async #answer(request: Request, target: string): Promise<Response> {
    const { method, headers } = request;
    const question = target.indexOf("?");
    const signed = parseSignedRequest(
      {
        method,
        path: question === -1 ? target : target.slice(0, question),
        query: question === -1 ? "" : target.slice(question + 1),
        headers,
      },
      { nowMs: this.#now(), allowUnsignedPayload: this.#options.overTls },
    );
    const grant = await this.#authenticate(signed);
    const operation = parseOperation(method, signed.params);
    const key = parseKey(signed.path, `${GATEWAY_PATH}/${GATEWAY_BUCKET}/`);
    if (!grantAllows(grant, ACTIONS[operation.name], key)) throw denied();
    await this.#requireActive(grant);

    const { payloadHash } = signed;
    return this.#perform(operation, { grant, key, path: requireObjectPath(key), headers, body: request.body, payloadHash });
  }

  async #authenticate(signed: ReturnType<typeof parseSignedRequest>): Promise<RunGrant> {
    const pair = await this.#options.grants.claimedBy(signed.accessKeyId);
    if (!pair) throw new Refusal(403, "InvalidAccessKeyId", "the access key is not known");
    if (!signed.isSignedWith(pair.secretAccessKey)) {
      throw new Refusal(403, "SignatureDoesNotMatch", "the signature does not match the request");
    }
    return pair.claimed;
  }

  async #requireActive(grant: RunGrant): Promise<void> {
    if (hasEnded(grant, this.#now())) throw new Refusal(403, "ExpiredToken", "the grant has ended");
    if (!(await this.#options.runs.isActive(grant, this.#now()))) throw denied("the job of this grant has ended");
  }

  async #perform(operation: Operation, call: Call): Promise<Response> {
    const { client } = this.#options;
    const { key, path, headers } = call;
    switch (operation.name) {
      case "GetObject":
        requireNoBody(call);
        return this.#get(key, parseRange(headers.get("range")));

      case "HeadObject": {
        requireNoBody(call);
        const file = await this.#storage.head(key);
        if (!file) throw notFound();
        return new Response(null, { headers: { "Content-Length": String(file.size), ...(file.etag && { ETag: file.etag }) } });
      }

      case "DeleteObject":
        requireNoBody(call);
        await this.#storage.delete(key);
        return new Response(null, { status: 204 });

      case "PutObject":
        return this.#upload(call, { operation: operation.name, headers: storedHeaders(headers) });

      case "CreateMultipartUpload": {
        requireNoBody(call);
        await this.#quotas.reserve(call.grant, 0);
        const uploadId = await createUpload(client, path, storedHeaders(headers));
        return xml(`<InitiateMultipartUploadResult><UploadId>${this.#sealUploadId(key, uploadId)}</UploadId></InitiateMultipartUploadResult>`);
      }

      case "UploadPart": {
        const uploadId = this.#openUploadId(key, operation.uploadId);
        return this.#upload(call, { operation: operation.name, query: { partNumber: String(operation.partNumber), uploadId } });
      }

      case "CompleteMultipartUpload": {
        const uploadId = this.#openUploadId(key, operation.uploadId);
        const parts = completedParts(await readSmallBody(call));
        if (!parts) throw new Refusal(400, "MalformedXML", "the list of parts is not valid");
        await this.#requireActive(call.grant);
        await completeUpload(client, path, uploadId, parts);
        return xml("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
      }

      case "AbortMultipartUpload":
        requireNoBody(call);
        await abortUpload(client, path, this.#openUploadId(key, operation.uploadId));
        return new Response(null, { status: 204 });
    }
  }

  async #get(key: string, range: { offset: number; length: number } | undefined): Promise<Response> {
    const file = await this.#storage.get(key, range);
    if (!file) throw notFound();
    if (range && !file.range?.length) {
      await file.body.cancel();
      throw new Refusal(416, "InvalidRange", "the range starts after the end of the object");
    }
    const headers = new Headers({
      "Content-Type": file.contentType,
      "Content-Length": String(file.range?.length ?? file.size),
      "Accept-Ranges": "bytes",
    });
    if (file.contentEncoding) headers.set("Content-Encoding", file.contentEncoding);
    if (file.etag) headers.set("ETag", file.etag);
    if (file.range) {
      const { offset, length, totalSize } = file.range;
      headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${totalSize}`);
    }
    return new Response(file.body, { status: file.range ? 206 : 200, headers });
  }

  async #upload(
    call: Call,
    to: { operation: string; headers?: Record<string, string>; query?: Record<string, string> },
  ): Promise<Response> {
    const { path, body, payloadHash } = call;
    const size = declaredLength(call.headers);
    const release = await this.#quotas.reserve(call.grant, size);
    const source = new SizedBody(body ?? new Blob([]).stream(), size);
    try {
      const { headers } = await this.#options.client.sendForHeaders({
        operation: to.operation,
        method: "PUT",
        path,
        query: to.query,
        headers: { ...to.headers, "Content-Length": String(size) },
        // An upload can stay open for longer than its run.
        body: verifiedBody(source.take(size), payloadHash, () => this.#requireActive(call.grant)),
      });
      if (!headers.etag) throw new S3Error({ operation: to.operation, status: 200, code: "MissingETag" });
      return new Response(null, { headers: { ETag: headers.etag } });
    } catch (e) {
      release();
      source.cancel();
      throw e;
    }
  }

  /** A store may accept an upload ID under any key, so the gateway ties each one to its own. */
  #sealUploadId(key: string, uploadId: string): string {
    return `${Buffer.from(uploadId).toString("base64url")}.${this.#uploadIdMac(key, uploadId).toString("base64url")}`;
  }

  #openUploadId(key: string, sealed: string): string {
    const [id = "", mac = ""] = sealed.split(".");
    const uploadId = Buffer.from(id, "base64url").toString();
    const received = Buffer.from(mac, "base64url");
    const expected = this.#uploadIdMac(key, uploadId);
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new Refusal(404, "NoSuchUpload", "the upload does not exist for this key");
    }
    return uploadId;
  }

  #uploadIdMac(key: string, uploadId: string): Buffer {
    return createHmac("sha256", this.#uploadIdKey).update(JSON.stringify([key, uploadId])).digest();
  }
}

function storedHeaders(headers: Headers): Record<string, string> {
  const encoding = headers.get("content-encoding") ?? undefined;
  // `aws-chunked` frames the body, and the frames would be stored with it.
  if (encoding !== undefined && encoding !== "gzip") throw denied("the content encoding is not supported");
  // File delivery needs it to answer a byte range of a file that is stored compressed.
  const originalSize = readOriginalSize(headers.get(ORIGINAL_SIZE_HEADER) ?? undefined);
  return {
    ...contentHeaders(headers.get("content-type") ?? "application/octet-stream", encoding),
    ...(originalSize !== undefined && { [ORIGINAL_SIZE_HEADER]: String(originalSize) }),
  };
}

function declaredLength(headers: Headers): number {
  const length = headers.get("content-length");
  if (length === null || headers.has("transfer-encoding")) {
    throw new Refusal(411, "MissingContentLength", "the body needs a Content-Length");
  }
  if (!/^\d{1,15}$/.test(length)) throw invalid("the Content-Length is not valid");
  if (Number(length) > MAX_UPLOAD_BYTES) throw new Refusal(400, "EntityTooLarge", "the body is too large for one request");
  return Number(length);
}

function requireNoBody({ headers, payloadHash }: Call): void {
  const length = headers.get("content-length");
  if ((length !== null && length !== "0") || headers.has("transfer-encoding") || !isEmptyPayload(payloadHash)) {
    throw invalid("the operation takes no body");
  }
}

async function readSmallBody({ headers, body, payloadHash }: Call): Promise<string> {
  const size = declaredLength(headers);
  if (size === 0 || !body) return "";
  if (size > MAX_PART_LIST_BYTES) throw new Refusal(400, "EntityTooLarge", "the list of parts is too large");
  const chunks: Uint8Array[] = [];
  for await (const chunk of verifiedBody(new SizedBody(body, size).take(size), payloadHash)) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function xml(body: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, { headers: { "Content-Type": "application/xml" } });
}

function notFound(): Refusal {
  return new Refusal(404, "NoSuchKey", "the object does not exist");
}

function asRefusal(e: unknown): Refusal {
  if (e instanceof Refusal) return e;
  console.error("Object gateway:", e);
  if (!(e instanceof S3Error)) return new Refusal(500, "InternalError", "the request failed");
  if (e.isMissing) return new Refusal(404, e.operation.includes("Part") || e.operation.includes("Multipart") ? "NoSuchUpload" : "NoSuchKey", "the object store has no such object or upload");
  if (e.status === null || e.status >= 500) return new Refusal(503, "ServiceUnavailable", "the object store did not answer");
  // The store's own refusal is about Serve's key or request, not about the container's.
  return new Refusal(502, "BadGateway", "the object store refused the request");
}
