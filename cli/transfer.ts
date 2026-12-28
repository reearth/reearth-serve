/**
 * Moving a file's bytes to the server, with a declared SHA-256 on every
 * request (ADR-017 P5).
 *
 * The hash is always computed before the first request: an upload session
 * takes it at creation, and a direct upload sends it as a header in front of
 * the body. A file read into memory is hashed from that buffer, so the cost
 * is CPU only. A file streamed from disk (over `LARGE_FILE_THRESHOLD`) is read
 * twice — once to hash, once to upload — and the hashing pass shows its own
 * progress. Reading a local disk is far faster than any upload link.
 *
 * Every upload sends the whole file. The server never tells a client whether
 * the workspace already stores the bytes (ADR-017 §4), so there is nothing to
 * skip; what a duplicate saves is storage on the server.
 *
 * The hash covers the bytes *sent*: after the CLI's own gzip, when it gzips.
 * The encoding is the CLI's decision and is stated to the server
 * (`Content-Encoding` on a direct upload, `contentEncoding` on a session), so
 * the CLI never predicts what the server will do.
 */
import { open } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { decodeJwt } from "jose";
import { isCompressiblePath } from "@reearth/compressible";
import { PATHS } from "../shared/paths";
import type {
  AssetMetadata, AssetUploadResult, AssetVersion, ErrorCode, MultipartUploadResult, PresignedUploadResult, UploadEncoding,
} from "../shared/api";
import { adoptSessionId, commonHeaders, formatBytes } from "./helpers";
import { progressLine, sha256Bytes, sha256File } from "./hash";

const MIB = 1024 * 1024;
export const MULTIPART_THRESHOLD = 100 * MIB;
export const PART_SIZE = 100 * MIB;
/** The largest body the Worker accepts on a direct upload. */
export const DIRECT_UPLOAD_LIMIT = 100 * MIB;
const MAX_CONCURRENCY = 4;
const MIN_COMPRESS_SIZE = 1024;

/** Retries of a direct upload the server could not store because of a concurrent change (`blob_unavailable`). */
const BLOB_UNAVAILABLE_RETRIES = 2;
/** Polling while a first upload is verified (`upload_under_verification`). */
const VERIFICATION_POLL_MIN_MS = 5_000;
const VERIFICATION_POLL_MAX_MS = 60_000;

/** Whether the CLI gzips a file before uploading it. Its own policy, stated to the server. */
export function shouldCompress(filename: string, size: number): boolean {
  if (size < MIN_COMPRESS_SIZE) return false;
  return isCompressiblePath(filename);
}

/** A failed request, with the server's machine-readable `code` when it sent one. */
export class UploadError extends Error {
  constructor(message: string, readonly status: number, readonly code?: ErrorCode) {
    super(message);
    this.name = "UploadError";
  }
}

export function hasCode(e: unknown, code: ErrorCode): e is UploadError {
  return e instanceof UploadError && e.code === code;
}

async function failure(res: Response, what: string): Promise<UploadError> {
  const text = await res.text();
  let code: ErrorCode | undefined;
  try {
    const parsed = JSON.parse(text) as { code?: unknown };
    if (typeof parsed.code === "string") code = parsed.code as ErrorCode;
  } catch {
    // not JSON: no code
  }
  return new UploadError(`${what} failed (${res.status}): ${text}`, res.status, code);
}

/** What the transfer functions need from the outside world; tests replace it. */
export interface TransferDeps {
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
  now: () => number;
}

export const defaultDeps: TransferDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (message) => console.error(message),
  now: () => Date.now(),
};

/** The bytes of one upload, in memory, with what the server is told about them. */
export interface Payload {
  fileName: string;
  contentType: string;
  /** The bytes sent: gzipped when `encoding` is gzip. */
  data: Uint8Array;
  /** Size of the file before any gzip. */
  originalSize: number;
  encoding: UploadEncoding;
  /** SHA-256 of `data`. */
  sha256: string;
  skipExtraction?: boolean;
}

export function preparePayload(fileName: string, contentType: string, fileData: Uint8Array, skipExtraction?: boolean): Payload {
  const gzip = shouldCompress(fileName, fileData.byteLength);
  const data = gzip ? new Uint8Array(gzipSync(fileData)) : fileData;
  return {
    fileName, contentType, data, originalSize: fileData.byteLength,
    encoding: gzip ? "gzip" : "identity", sha256: sha256Bytes(data), skipExtraction,
  };
}

/** Gives the headers that say who asks. Called for each request, because a login is renewed. */
type Caller = () => Promise<Record<string, string>>;

/**
 * One caller for every request of a command. Another command may sign in or out
 * meanwhile, and to anyone else the asset looks deleted.
 */
async function sameCaller(): Promise<Caller> {
  const first = await commonHeaders();
  if (!first.Authorization) return async () => first;
  const user = userOf(first.Authorization);
  return async () => {
    const now = await commonHeaders();
    if (!now.Authorization || userOf(now.Authorization) !== user) {
      throw new Error("Your login ended or changed while this command was running. Check it with reearth-serve whoami, then run this command again.");
    }
    return now;
  };
}

function userOf(authorization: string): string {
  try {
    const { iss, sub } = decodeJwt(authorization.slice("Bearer ".length));
    return JSON.stringify([iss, sub]);
  } catch {
    // An old login may hold a token that is not a JWT. The server says what it makes of it.
    return authorization;
  }
}

// --- Direct uploads (through the Worker) ---

async function postDirect(endpoint: string, path: string, p: Payload, caller: Caller): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": p.contentType,
    "Content-Length": String(p.data.byteLength),
    "X-Filename": p.fileName,
    "X-Content-SHA256": p.sha256,
    ...(await caller()),
  };
  if (p.encoding === "gzip") {
    headers["Content-Encoding"] = "gzip";
    headers["X-Original-Size"] = String(p.originalSize);
  }
  if (p.skipExtraction) headers["X-Skip-Extraction"] = "true";
  const res = await fetch(`${endpoint}${path}`, { method: "POST", headers, body: p.data as BodyInit });
  adoptSessionId(res, headers);
  return res;
}

/** One direct upload. A 409 is the caller's to handle; 401/403/404/413 would only repeat. */
async function sendDirect<T>(endpoint: string, path: string, p: Payload, caller: Caller): Promise<T> {
  const res = await postDirect(endpoint, path, p, caller);
  if (!res.ok) throw await failure(res, "Upload");
  return res.json() as Promise<T>;
}

async function sendDirectWithRetry<T>(endpoint: string, path: string, p: Payload, deps: TransferDeps, caller: Caller = commonHeaders): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await sendDirect<T>(endpoint, path, p, caller);
    } catch (e) {
      if (hasCode(e, "blob_unavailable") && attempt < BLOB_UNAVAILABLE_RETRIES) {
        deps.log("The server could not store the upload because of a concurrent change; uploading again.");
        continue;
      }
      throw e;
    }
  }
}

/** `POST /api/v1/assets`, retried on `blob_unavailable`. */
export function uploadDirect(endpoint: string, p: Payload, deps: TransferDeps = defaultDeps): Promise<AssetUploadResult> {
  return sendDirectWithRetry(endpoint, PATHS.assets, p, deps);
}

/** What both ways of adding a version answer. */
export interface VersionUploaded { version: AssetVersion; url: string; siteUrl?: string }

/**
 * Add a version with `send`, waiting for the asset's first upload if need be.
 *
 * While that upload is still being verified against its declared hash (a
 * large presigned upload, minutes per hundred GiB), the server refuses new
 * versions with `upload_under_verification`. The CLI then polls the asset,
 * without sending the body again, for up to `waitMs`, and calls `send` once
 * more when the asset is settled. When the wait ends it calls `send` once more
 * all the same: the asset does not show a verification that has stopped, the
 * answer does. A 0 wait fails at once.
 */
async function onceVerified<T>(
  endpoint: string, assetId: string, waitMs: number, deps: TransferDeps, send: (caller: Caller) => Promise<T>,
): Promise<T> {
  const deadline = deps.now() + waitMs;
  const caller = await sameCaller();
  for (;;) {
    try {
      return await send(caller);
    } catch (e) {
      if (!hasCode(e, "upload_under_verification")) throw e;
      await waitForVerification(endpoint, assetId, deadline, waitMs, deps, caller);
    }
  }
}

/** `POST /api/v1/assets/{id}`: a new version through the server. */
export async function uploadVersionDirect(
  endpoint: string, assetId: string, p: Payload, waitMs: number, deps: TransferDeps = defaultDeps,
): Promise<VersionUploaded> {
  return onceVerified(endpoint, assetId, waitMs, deps, (caller) =>
    sendDirectWithRetry<VersionUploaded>(endpoint, PATHS.assetUpload(assetId), p, deps, caller));
}

/** `POST /api/v1/assets/{id}/uploads`: a new version through a session. `null` when the server has no presigned uploads (501). */
export async function uploadVersionViaSession(
  endpoint: string, assetId: string, u: SessionUpload, waitMs: number, deps: TransferDeps = defaultDeps,
): Promise<VersionUploaded | null> {
  return onceVerified(endpoint, assetId, waitMs, deps, (caller) =>
    sessionWithRetry<VersionUploaded>(endpoint, PATHS.assetVersionUploads(assetId), u, deps, caller));
}

async function waitForVerification(
  endpoint: string,
  assetId: string,
  deadline: number,
  waitMs: number,
  deps: TransferDeps,
  caller: Caller,
): Promise<void> {
  const stillPending = () => new Error(
    `The first upload of asset ${assetId} is still being verified against its declared SHA-256 ` +
    `(integrity: pending)${waitMs > 0 ? ` after waiting ${Math.round(waitMs / 60_000)} min` : ""}. ` +
    `A version can be added once it is verified; check with \`asset show ${assetId}\` and run this command again.`,
  );
  if (deps.now() >= deadline) throw stillPending();
  deps.log(`The first upload of asset ${assetId} is still being verified (integrity: pending); waiting up to ${Math.max(1, Math.round((deadline - deps.now()) / 60_000))} min...`);
  let delay = VERIFICATION_POLL_MIN_MS;
  for (;;) {
    const remaining = deadline - deps.now();
    if (remaining <= 0) return;
    await deps.sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, VERIFICATION_POLL_MAX_MS);
    const headers = await caller();
    const res = await fetch(`${endpoint}${PATHS.asset(assetId)}`, { headers });
    adoptSessionId(res, headers);
    if (res.status === 404) {
      await res.text().catch(() => {});
      throw new Error(
        `Asset ${assetId} is gone: its first upload failed verification (the stored bytes did not match ` +
        "their declared SHA-256) and was deleted, so there is nothing to add a version to. Upload the file again as a new asset.",
      );
    }
    if (!res.ok) throw await failure(res, "Checking the asset");
    const { asset } = await res.json() as { asset: AssetMetadata };
    if (asset.integrity !== "pending") {
      deps.log("Verification finished; uploading the version.");
      return;
    }
  }
}

// --- Presigned upload sessions ---

/** Where a session's bytes come from: a buffer, or a file read part by part. */
export interface ByteSource {
  /** Bytes that will be sent (after any gzip). */
  size: number;
  read(start: number, length: number): Promise<Uint8Array>;
}

export function bufferSource(data: Uint8Array): ByteSource {
  return { size: data.byteLength, read: async (start, length) => data.subarray(start, start + length) };
}

export interface SessionUpload {
  fileName: string;
  contentType: string;
  originalSize: number;
  encoding: UploadEncoding;
  sha256: string;
  skipExtraction?: boolean;
  source: ByteSource;
}

async function uploadPartWithRetry(url: string, data: Uint8Array, signal: AbortSignal, retries = 2): Promise<string> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { method: "PUT", body: data as BodyInit, signal });
    if (res.ok) {
      const etag = res.headers.get("ETag");
      if (!etag) throw new Error("Missing ETag in part upload response");
      return etag;
    }
    if (attempt === retries) {
      const body = await res.text();
      throw new Error(`Part upload failed (${res.status}): ${body}`);
    }
  }
  throw new Error("Unreachable");
}

const PUT_RETRY_DELAYS_MS = [1000, 5000];

/** After a 5xx nobody knows whether the bytes were stored; 409 and 429 refuse them. A 501 says that the store cannot do it. */
const mayRetryPut = (status: number) => (status >= 500 && status !== 501) || status === 409 || status === 429;

/**
 * The URL is signed to create only. A 412 after a lost answer or a 5xx is taken
 * as "the bytes arrived"; the completion checks them where it knows their hash.
 * Any other 412 means that somebody else used the URL.
 */
async function putWithRetry(url: string, headers: Record<string, string>, data: Uint8Array, deps: TransferDeps, signal: AbortSignal): Promise<void> {
  let mayBeStored = false;
  for (let attempt = 0; ; attempt++) {
    const last = attempt === PUT_RETRY_DELAYS_MS.length;
    const res = await fetch(url, { method: "PUT", headers, body: data as BodyInit, signal }).catch((e: unknown) => {
      if (last || signal.aborted) throw e;
      return null;
    });
    if (res?.ok || (res?.status === 412 && mayBeStored)) return;
    if (res && (last || !mayRetryPut(res.status))) {
      throw new Error(`Direct upload to storage failed (${res.status}): ${await res.text()}\nTo send the file through the server instead, use --direct.`);
    }
    if (!res || res.status >= 500) mayBeStored = true;
    await res?.body?.cancel().catch(() => {});
    await deps.sleep(PUT_RETRY_DELAYS_MS[attempt]);
  }
}

/** `owner` is the anonymous session that started the upload. Another command may have signed in since, or saved another session. */
const ownerHeaders = async (caller: Caller, owner: string | undefined): Promise<Record<string, string>> => (owner ? { "X-Session-Id": owner } : caller());

async function complete<T>(endpoint: string, uploadId: string, caller: Caller, owner: string | undefined, signal: AbortSignal, parts?: { partNumber: number; etag: string }[]): Promise<T> {
  const headers = await ownerHeaders(caller, owner);
  const res = await fetch(`${endpoint}${PATHS.completeUpload(uploadId)}`, {
    method: "POST",
    headers: { ...(parts && { "Content-Type": "application/json" }), ...headers },
    ...(parts && { body: JSON.stringify({ parts }) }),
    signal,
  });
  adoptSessionId(res, headers);
  if (!res.ok) throw await failure(res, "Upload completion");
  return res.json() as Promise<T>;
}

const CANCEL_TIMEOUT_MS = 5000;

/**
 * Runs `upload`, and cancels the session when that fails or Ctrl-C stops it, so
 * that it does not hold room under a quota for longer than it must. The server
 * ends such a session later by itself, so a failed cancel is not reported.
 */
async function cancelUnlessDone<T>(cancel: (signal: AbortSignal) => Promise<unknown>, upload: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const interrupted = new AbortController();
  let cancelled: Promise<unknown> | undefined;
  const cancelOnce = () => cancelled ??= within(CANCEL_TIMEOUT_MS, cancel).catch(() => {});
  // Once: a second Ctrl-C ends the command at once.
  const stop = () => {
    interrupted.abort();
    void cancelOnce().then(() => process.exit(130));
  };
  process.once("SIGINT", stop);
  try {
    return await upload(interrupted.signal);
  } catch (e) {
    await cancelOnce();
    throw e;
  } finally {
    process.off("SIGINT", stop);
  }
}

/** `run`, given up after `ms` also while it waits for something that takes no signal. */
function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  return Promise.race([run(signal), new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))]);
}

/**
 * One session: create it at `path` with the declared hash and the stated encoding,
 * upload the parts, complete.
 * `null` when the server has no presigned uploads (501) or no such route.
 */
async function runSession<T>(endpoint: string, path: string, u: SessionUpload, deps: TransferDeps, caller: Caller): Promise<T | null> {
  const { source } = u;
  const isMultipart = source.size > MULTIPART_THRESHOLD;
  const partCount = isMultipart ? Math.ceil(source.size / PART_SIZE) : undefined;

  const asked = await caller();
  const initRes = await fetch(`${endpoint}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...asked },
    body: JSON.stringify({
      filename: u.fileName, contentType: u.contentType, size: u.originalSize, partCount,
      sha256: u.sha256, contentEncoding: u.encoding,
      ...(u.skipExtraction && { skipExtraction: true }),
    }),
  });
  // The server starts a session when it knows neither our session nor our login.
  adoptSessionId(initRes, asked);
  const owner = initRes.headers.get("X-Session-Id") ?? asked["X-Session-Id"];
  if (initRes.status === 501) return null;
  // A server without this route answers 404 too, but not with this API's error body.
  if (initRes.status === 404 && !(initRes.headers.get("Content-Type") ?? "").includes("application/json")) return null;
  if (!initRes.ok) throw await failure(initRes, "Upload session creation");

  const session = await initRes.json() as PresignedUploadResult | MultipartUploadResult;
  return cancelUnlessDone(
    async (signal) => fetch(`${endpoint}${PATHS.upload(session.uploadId)}`, { method: "DELETE", headers: await ownerHeaders(caller, owner), signal }),
    (signal) => sendAndComplete<T>(endpoint, session, u, deps, caller, owner, signal),
  );
}

async function sendAndComplete<T>(
  endpoint: string, session: PresignedUploadResult | MultipartUploadResult, u: SessionUpload, deps: TransferDeps, caller: Caller, owner: string | undefined,
  signal: AbortSignal,
): Promise<T> {
  const { source } = u;
  // A server that predates stated encodings decides for itself; if it decided
  // otherwise, the declared hash names other bytes than it expects.
  const answered = session.contentEncoding ?? "identity";
  if (answered !== u.encoding) {
    throw new Error(
      `The server answered contentEncoding "${answered}" to an upload stated as "${u.encoding}"; ` +
      "it predates this CLI. Upgrade the server, or upload with --direct.",
    );
  }

  if ("parts" in session) {
    const etags: { partNumber: number; etag: string }[] = [];
    const parts = session.parts.filter((part) => (part.partNumber - 1) * PART_SIZE < source.size);
    if (parts.length !== Math.ceil(source.size / PART_SIZE)) {
      throw new Error(`The server gave ${parts.length} part URLs, too few for the file`);
    }
    const showProgress = parts.length > 1;
    for (let i = 0; i < parts.length; i += MAX_CONCURRENCY) {
      const batch = parts.slice(i, i + MAX_CONCURRENCY);
      const results = await Promise.all(batch.map(async (part) => {
        const start = (part.partNumber - 1) * PART_SIZE;
        const chunk = await source.read(start, Math.min(PART_SIZE, source.size - start));
        return { partNumber: part.partNumber, etag: await uploadPartWithRetry(part.url, chunk, signal) };
      }));
      etags.push(...results);
      if (showProgress) process.stderr.write(`\ruploaded ${Math.min(i + MAX_CONCURRENCY, parts.length)}/${parts.length} parts`);
    }
    if (showProgress) process.stderr.write("\n");
    return complete(endpoint, session.uploadId, caller, owner, signal, etags);
  }

  await putWithRetry(session.url, session.headers, await source.read(0, source.size), deps, signal);
  return complete(endpoint, session.uploadId, caller, owner, signal);
}

/**
 * A `blob_unavailable` (which current servers never send for a session) is
 * retried with a new session, since the old one is spent.
 */
async function sessionWithRetry<T>(endpoint: string, path: string, u: SessionUpload, deps: TransferDeps, caller: Caller = commonHeaders): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await runSession<T>(endpoint, path, u, deps, caller);
    } catch (e) {
      if (hasCode(e, "blob_unavailable") && attempt < BLOB_UNAVAILABLE_RETRIES) {
        deps.log("The server could not store the upload because of a concurrent change; starting a new upload session.");
        continue;
      }
      throw e;
    }
  }
}

/** `POST /api/v1/assets/uploads`: a new asset through a session. `null` when the server has no presigned uploads (501). */
export function uploadViaSession(
  endpoint: string, u: SessionUpload, deps: TransferDeps = defaultDeps,
): Promise<AssetUploadResult | null> {
  return sessionWithRetry(endpoint, PATHS.uploads, u, deps);
}

/**
 * `send` a file too large to read into memory, as a session streamed from
 * disk. It is hashed first, in its own streaming pass with progress, and sent
 * as is (`identity`): gzipping it would take another pass to learn the size,
 * and the parts must be cut from the bytes the hash names.
 */
export async function withLargeFile<T>(
  file: { path: string; name: string; contentType: string; size: number; skipExtraction?: boolean },
  send: (u: SessionUpload) => Promise<T>,
): Promise<T> {
  const progress = progressLine("hashing", file.size, formatBytes);
  const sha256 = await sha256File(file.path, progress.update);
  progress.done();

  const fh = await open(file.path, "r");
  try {
    const source: ByteSource = {
      size: file.size,
      async read(start, length) {
        const chunk = Buffer.alloc(length);
        const { bytesRead } = await fh.read(chunk, 0, length, start);
        if (bytesRead !== length) throw new Error(`${file.path} changed while it was being uploaded`);
        return chunk;
      },
    };
    return await send({
      fileName: file.name, contentType: file.contentType, originalSize: file.size, encoding: "identity", sha256,
      skipExtraction: file.skipExtraction, source,
    });
  } finally {
    await fh.close();
  }
}
