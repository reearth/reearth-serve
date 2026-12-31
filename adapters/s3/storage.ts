import type { IncomingMessage } from "node:http";
import type { StoredFile, UploadPart } from "../../core/asset/model";
import { ChecksumMismatchError, EMPTY_SHA256 } from "../../core/asset/integrity";
import type { FileStorage, PutResult } from "../../core/asset/repository";
import { ORIGINAL_SIZE, readOriginalSize } from "../../core/asset/original-size";
import { bodyStream } from "./body-stream";
import { objectPath, requireObjectPath, type ObjectPath, type S3Client } from "./client";
import { S3Error } from "./error";
import { abortUpload, completeUpload, createUpload } from "./multipart";
import { checksumHeaders, contentHeaders } from "./presigned";
import { SizedBody } from "./sized-body";
import { errorCode, listResult, rootElement } from "./xml";

export const ORIGINAL_SIZE_HEADER = `x-amz-meta-${ORIGINAL_SIZE}`;
const GIB = 1024 ** 3;
const MAX_PARTS = 10_000;
const MAX_LIST_BYTES = 16 * 1024 * 1024;
const DELETE_CONCURRENCY = 16;
/** Without it a store does not say which checksum it holds. */
const CHECKSUM_MODE = { "x-amz-checksum-mode": "ENABLED" };

type Range = { offset: number; length: number };
type Head = NonNullable<Awaited<ReturnType<FileStorage["head"]>>>;
type Description = Omit<StoredFile, "body"> & Pick<Head, "sha256" | "uploadedAt">;

export type S3FileStorageOptions = {
  /** Largest object sent in one request. S3 allows 5 GiB. */
  maxSinglePutBytes?: number;
  /** Grows for an object that would need more than 10,000 parts. */
  partBytes?: number;
};

/** `FileStorage` on an S3-compatible object store (ADR-012 §1). */
export class S3FileStorage implements FileStorage {
  readonly #client: S3Client;
  readonly #maxSinglePutBytes: number;
  readonly #partBytes: number;

  constructor(client: S3Client, options: S3FileStorageOptions = {}) {
    this.#client = client;
    this.#maxSinglePutBytes = options.maxSinglePutBytes ?? 5 * GIB;
    this.#partBytes = options.partBytes ?? GIB / 2;
  }

  async put(
    key: string,
    body: ReadableStream<Uint8Array>,
    contentType: string,
    size: number,
    options?: { contentEncoding?: string; sha256?: string; originalSize?: number },
  ): Promise<PutResult> {
    const source = new SizedBody(body, size, options?.sha256);
    try {
      if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("the object size must be a whole number of bytes");
      const declared = options?.sha256?.toLowerCase();
      // An empty object is complete before any chunk could be held back.
      if (size === 0 && declared && declared !== EMPTY_SHA256) throw new ChecksumMismatchError(declared, EMPTY_SHA256);
      const path = requireObjectPath(key);
      const headers = {
        ...contentHeaders(contentType, options?.contentEncoding),
        ...(options?.originalSize !== undefined && { [ORIGINAL_SIZE_HEADER]: String(options.originalSize) }),
      };
      if (size > this.#maxSinglePutBytes) {
        await this.#putInParts(path, source, size, headers);
      } else {
        await this.#client.sendForHeaders({
          operation: "PutObject",
          method: "PUT",
          path,
          headers: { ...headers, ...checksumHeaders(declared), "Content-Length": String(size) },
          body: source.take(size),
        });
      }
      return { sha256: size === 0 ? EMPTY_SHA256 : source.sha256 };
    } catch (e) {
      source.cancel();
      throw e;
    }
  }

  /** Hash a body without storing it, with the length check of `put`. */
  async digest(body: ReadableStream<Uint8Array>, size: number): Promise<PutResult> {
    const source = new SizedBody(body, size);
    try {
      for await (const _chunk of source.take(size));
      return { sha256: source.sha256 };
    } catch (e) {
      source.cancel();
      throw e;
    }
  }

  async #putInParts(path: ObjectPath, source: SizedBody, size: number, headers: Record<string, string>): Promise<void> {
    const partBytes = Math.max(this.#partBytes, Math.ceil(size / MAX_PARTS));
    const uploadId = await createUpload(this.#client, path, headers);
    try {
      const parts: UploadPart[] = [];
      for (let offset = 0; offset < size; offset += partBytes) {
        const partNumber = parts.length + 1;
        const length = Math.min(partBytes, size - offset);
        const operation = "UploadPart";
        const response = await this.#client.sendForHeaders({
          operation,
          method: "PUT",
          path,
          query: { partNumber: String(partNumber), uploadId },
          headers: { "Content-Length": String(length) },
          body: source.take(length),
        });
        const { etag } = response.headers;
        if (!etag) throw new S3Error({ operation, status: 200, code: "MissingETag" });
        parts.push({ partNumber, etag });
      }
      await completeUpload(this.#client, path, uploadId, parts);
    } catch (e) {
      // Best effort: the upload's own failure is what the caller needs.
      await abortUpload(this.#client, path, uploadId).catch(() => {});
      throw e;
    }
  }

  async get(key: string, range?: Range): Promise<StoredFile | null> {
    const path = objectPath(key);
    if (path === null) return null;
    if (range && range.length <= 0) return this.#emptyRange(path, range.offset);

    const operation = "GetObject";
    let response: IncomingMessage;
    try {
      response = await this.#client.send({
        operation,
        method: "GET",
        path,
        headers: range && { Range: rangeHeader(range) },
      });
    } catch (e) {
      if (!(e instanceof S3Error)) throw e;
      if (e.isMissing) return null;
      if (range && e.status === 416) return this.#emptyRange(path, range.offset);
      throw e;
    }
    try {
      const file = describe(response, operation);
      if (range && !file.range) file.range = wholeAsRange(file.size, range, operation);
      requireRange(file.range, range, operation);
      const { offset, length } = file.range ?? { offset: 0, length: file.size };
      const reopen = (skip: number) => this.#resume(path, file, { offset: offset + skip, length: length - skip });
      return { ...file, body: bodyStream({ operation, response, length, timeouts: this.#client.timeouts, reopen }) };
    } catch (e) {
      response.destroy();
      throw e;
    }
  }

  /** The rest of an object that was partly read, provided it is still the same object. */
  async #resume(path: ObjectPath, file: Description, range: Range): Promise<IncomingMessage> {
    const operation = "GetObject";
    const { etag, size } = file;
    if (!etag || etag.startsWith("W/")) throw new S3Error({ operation, status: null, code: "NotResumable" });
    const headers = { Range: rangeHeader(range), "If-Match": etag };
    const response = await this.#client.send({ operation, method: "GET", path, headers });
    try {
      const rest = describe(response, operation);
      const continues =
        rest.etag === etag && rest.size === size && rest.range?.offset === range.offset && rest.range.length === range.length;
      if (!continues) throw new S3Error({ operation, status: response.statusCode ?? null, code: "ResumeMismatch" });
      return response;
    } catch (e) {
      response.destroy();
      throw e;
    }
  }

  /** HTTP has no way to ask for zero bytes, so only the metadata is read. */
  async #emptyRange(path: ObjectPath, offset: number): Promise<StoredFile | null> {
    const file = await this.#describe(path);
    if (!file) return null;
    return {
      ...file,
      body: new Blob([]).stream(),
      range: { offset: Math.min(offset, file.size), length: 0, totalSize: file.size },
    };
  }

  async head(key: string): Promise<Head | null> {
    const path = objectPath(key);
    const file = path && (await this.#describe(path));
    if (!file) return null;
    const { size, contentEncoding, etag, sha256, uploadedAt } = file;
    return { size, contentEncoding, etag, sha256, uploadedAt };
  }

  async #describe(path: ObjectPath): Promise<Description | null> {
    try {
      return await this.#headOrProbe(path);
    } catch (e) {
      if (e instanceof S3Error && e.isMissing) return null;
      throw e;
    }
  }

  async #headOrProbe(path: ObjectPath): Promise<Description> {
    const operation = "HeadObject";
    try {
      return describe(await this.#client.sendForHeaders({ operation, method: "HEAD", path, headers: CHECKSUM_MODE }), operation);
    } catch (e) {
      if (!(e instanceof S3Error && e.status === 400)) throw e;
      // A HEAD response cannot carry an error code, and some stores answer 400
      // for a key too long to exist. A GET says which it was.
      const response = await this.#client.send({ operation, method: "GET", path, headers: { Range: "bytes=0-0", ...CHECKSUM_MODE } });
      response.destroy();
      return describe(response, operation);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.#client.sendForHeaders({ operation: "DeleteObject", method: "DELETE", path: requireObjectPath(key) });
    } catch (e) {
      if (!(e instanceof S3Error && e.isMissing)) throw e;
    }
  }

  /**
   * One request per key: not every compatible store has the batch call. Every
   * key is tried before a failure is reported.
   */
  async deleteMany(keys: string[]): Promise<void> {
    const failures: unknown[] = [];
    const queue = keys.values();
    const worker = async () => {
      for (const key of queue) await this.delete(key).catch((e: unknown) => failures.push(e));
    };
    await Promise.all(Array.from({ length: DELETE_CONCURRENCY }, worker));
    if (failures.length > 0) throw failures[0];
  }

  async list(prefix: string, options?: { limit?: number; cursor?: string }): Promise<{ keys: string[]; cursor?: string }> {
    const operation = "ListObjectsV2";
    const xml = await this.#client.sendForText(
      {
        operation,
        method: "GET",
        path: "bucket",
        query: {
          "list-type": "2",
          "encoding-type": "url",
          "max-keys": String(options?.limit ?? 1000),
          prefix,
          ...(options?.cursor !== undefined && { "continuation-token": options.cursor }),
        },
      },
      MAX_LIST_BYTES,
    );
    // Anything else would read as a short listing, and cleanup would stop early.
    if (rootElement(xml) !== "ListBucketResult" || !xml.includes("</ListBucketResult>")) {
      throw new S3Error({ operation, status: 200, code: errorCode(xml) });
    }
    const { keys, truncated, nextToken } = listResult(xml);
    // Cleanup deletes whatever this returns.
    if (keys.some((key) => !key.startsWith(prefix))) {
      throw new S3Error({ operation, status: 200, code: "KeyOutsidePrefix" });
    }
    if (truncated && !nextToken) throw new S3Error({ operation, status: 200, code: "MissingContinuationToken" });
    return { keys, cursor: truncated ? nextToken : undefined };
  }
}

function rangeHeader({ offset, length }: Range): string {
  const last = offset + length - 1;
  return `bytes=${offset}-${last < Number.MAX_SAFE_INTEGER ? last : ""}`;
}

function describe(response: IncomingMessage, operation: string): Description {
  const { headers, statusCode = null } = response;
  const file = {
    contentType: headers["content-type"] ?? "application/octet-stream",
    contentEncoding: headers["content-encoding"],
    originalSize: readOriginalSize(headers[ORIGINAL_SIZE_HEADER]?.toString()),
    etag: headers.etag,
    sha256: storedSha256(headers["x-amz-checksum-sha256"]),
    uploadedAt: headers["last-modified"] ? Date.parse(headers["last-modified"]) || undefined : undefined,
  };
  // Without it a cut connection looks like the end.
  if (headers["content-length"] === undefined) {
    throw new S3Error({ operation, status: statusCode, code: "MissingContentLength" });
  }
  const length = Number(headers["content-length"]);
  if (statusCode === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers["content-range"] ?? "");
    const [offset, last, totalSize] = (match ?? []).slice(1).map(Number);
    if (!match || last >= totalSize || length !== last - offset + 1) {
      throw new S3Error({ operation, status: statusCode, code: "InvalidContentRange" });
    }
    return { ...file, size: totalSize, range: { offset, length, totalSize } };
  }
  return { ...file, size: length };
}

/** A multipart object may report a hash of its part hashes (`<base64>-<parts>`), which says nothing about its bytes. */
function storedSha256(header: string | string[] | undefined): string | undefined {
  if (typeof header !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(header)) return undefined;
  return Buffer.from(header, "base64").toString("hex");
}

function requireRange(received: Range | undefined, asked: Range | undefined, operation: string): void {
  if (!received && !asked) return;
  // An empty object has no byte to start at, so its range starts at 0.
  const matches =
    received && asked && (received.length === 0 || received.offset === asked.offset) && received.length <= asked.length;
  if (!matches) throw new S3Error({ operation, status: 206, code: "UnexpectedRange" });
}

/** A store may answer a range that covers the whole object with a plain 200. */
function wholeAsRange(size: number, range: Range, operation: string): NonNullable<StoredFile["range"]> {
  if (size > 0 && (range.offset > 0 || range.length < size)) {
    throw new S3Error({ operation, status: 200, code: "RangeIgnored" });
  }
  return { offset: 0, length: size, totalSize: size };
}
