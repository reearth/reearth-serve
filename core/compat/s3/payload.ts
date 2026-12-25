/**
 * Request bodies (ADR-019 section 4). Whatever a request declares about its
 * bytes, a hash, chunk signatures, a checksum or a length, is checked before
 * the last of them is handed on, so nothing refused is ever stored whole.
 */

import { CHECKSUM_ALGORITHMS, digesterOf, parseChecksum, type Checksum, type ChecksumAlgorithm } from "../checksum";
import { base64Of, createHasher, fromBase64, hexOf } from "../hash";
import type { ExactHashes } from "../model";
import type { PartBody } from "../multipart";
import { hashesOnceRead, verifiedStream } from "../verified";
import type { AuthenticatedRequest } from "./auth";
import { refuse, s3Error, type S3Error, type S3Result } from "./errors";
import { EMPTY_SHA256, type Signer } from "./sigv4";

export const MAX_OBJECT_BYTES = 5 * 1024 * 1024 * 1024;

const MAX_CHUNK_HEADER_BYTES = 128;
const MAX_TRAILER_BYTES = 1024;
const MAX_TRAILERS = 8;
/** S3's floor for every chunk but the last, which bounds the signatures a body can ask for. */
const MIN_SIGNED_CHUNK_BYTES = 8 * 1024;
/**
 * A chunk may hold one byte, and every piece handed on costs each stage behind
 * it a call. So the data is handed on in blocks, one held at a time.
 */
export const BLOCK_BYTES = 64 * 1024;
const LATIN1 = new TextDecoder("latin1");
const TRAILER_SIGNATURE = "x-amz-trailer-signature";

type PayloadMode =
  | { kind: "hashed"; sha256: string }
  | { kind: "unsigned" }
  | { kind: "chunked"; signed: boolean; trailer: boolean };

const STREAMING: Record<string, PayloadMode> = {
  "STREAMING-UNSIGNED-PAYLOAD-TRAILER": { kind: "chunked", signed: false, trailer: true },
  "STREAMING-AWS4-HMAC-SHA256-PAYLOAD": { kind: "chunked", signed: true, trailer: false },
  "STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER": { kind: "chunked", signed: true, trailer: true },
};

function modeOf(payload: string): PayloadMode | null {
  if (payload === "UNSIGNED-PAYLOAD") return { kind: "unsigned" };
  if (/^[0-9a-f]{64}$/.test(payload)) return { kind: "hashed", sha256: payload };
  return Object.hasOwn(STREAMING, payload) ? STREAMING[payload] : null;
}

const checksumHeader = (algorithm: ChecksumAlgorithm) => `x-amz-checksum-${algorithm}`;

export const CHECKSUM_HEADERS = CHECKSUM_ALGORITHMS.map(checksumHeader);

/** What a request says its body's checksum is. A trailer's value is known once the body was read. */
type Declared = { algorithm: ChecksumAlgorithm; value: string | null };

export function checksumHeadersOf(header: AuthenticatedRequest["header"]): S3Result<Checksum | null> {
  const given = CHECKSUM_ALGORITHMS.flatMap((algorithm) => {
    const value = header(checksumHeader(algorithm));
    return value === null ? [] : [{ algorithm, value }];
  });
  if (given.length > 1) return refuse("InvalidRequest", "Expecting a single x-amz-checksum- header.");
  const [declared] = given;
  if (!declared) return { ok: true, value: null };
  const checksum = parseChecksum(declared.algorithm, declared.value);
  return checksum ? { ok: true, value: checksum } : refuse("InvalidRequest", `Value for ${checksumHeader(declared.algorithm)} header is invalid.`);
}

function declaredChecksum(header: AuthenticatedRequest["header"], mode: PayloadMode): S3Result<Declared | null> {
  const headers = checksumHeadersOf(header);
  if (!headers.ok) return headers;
  let declared: Declared | null = headers.value;
  const trailer = header("x-amz-trailer")?.trim().toLowerCase() ?? null;
  const trailing = mode.kind === "chunked" && mode.trailer;
  if (trailing !== (trailer !== null)) return refuse("InvalidRequest", "x-amz-trailer and x-amz-content-sha256 do not agree on a trailer.");
  if (trailer !== null) {
    const algorithm = CHECKSUM_ALGORITHMS.find((a) => checksumHeader(a) === trailer);
    if (!algorithm) return refuse("InvalidRequest", "The value specified in the x-amz-trailer header is not supported.");
    if (declared) return refuse("InvalidRequest", "Expecting a single x-amz-checksum- header.");
    declared = { algorithm, value: null };
  }
  const named = header("x-amz-sdk-checksum-algorithm");
  if (named !== null && named.toLowerCase() !== declared?.algorithm) {
    return refuse("InvalidRequest", "x-amz-sdk-checksum-algorithm specified, but no corresponding x-amz-checksum-* or x-amz-trailer headers were found.");
  }
  return { ok: true, value: declared };
}

function contentMd5(header: AuthenticatedRequest["header"]): S3Result<string | null> {
  const value = header("content-md5");
  if (value === null) return { ok: true, value: null };
  try {
    if (fromBase64(value.trim()).length === 16) return { ok: true, value: base64Of(fromBase64(value.trim())) };
  } catch {
    // Not base64: refused below.
  }
  return refuse("InvalidDigest");
}

function declaredSize(header: AuthenticatedRequest["header"], mode: PayloadMode): S3Result<number> {
  const raw = header(mode.kind === "chunked" ? "x-amz-decoded-content-length" : "content-length");
  if (raw === null) return refuse("MissingContentLength");
  if (!/^\d{1,16}$/.test(raw)) return refuse("InvalidArgument", "The body's length is not a number.");
  return Number(raw) > MAX_OBJECT_BYTES ? refuse("EntityTooLarge") : { ok: true, value: Number(raw) };
}

class Refused extends Error {
  constructor(readonly reason: S3Error) {
    super(reason.message);
  }
}

type ChunkedOptions = {
  size: number;
  /** Null when the chunks carry no signatures. */
  signatures: { seed: string; signer: Signer } | null;
  /** The one trailer the request announced. */
  trailer: string | null;
  onTrailer(value: string): void;
};

/** The data of an `aws-chunked` body, in blocks of `BLOCK_BYTES`. The last one follows every check made here. */
async function* decodeChunks(reader: ReadableStreamDefaultReader<Uint8Array>, options: ChunkedOptions): AsyncGenerator<Uint8Array, void, void> {
  const { signatures, trailer } = options;
  let buffered: Uint8Array = new Uint8Array(0);
  let signature = signatures?.seed ?? "";
  let remaining = options.size;
  let block = new Uint8Array(Math.min(BLOCK_BYTES, options.size));
  let filled = 0;

  const refuseWith = (...args: Parameters<typeof s3Error>) => new Refused(s3Error(...args));

  async function fill(): Promise<boolean> {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (value.length === 0) continue;
      const joined = new Uint8Array(buffered.length + value.length);
      joined.set(buffered);
      joined.set(value, buffered.length);
      buffered = buffered.length === 0 ? value : joined;
      return true;
    }
  }

  /** The next line, or null when more has to be read for it. */
  function bufferedLine(limit: number): string | null {
    const end = buffered.subarray(0, limit + 2).indexOf(0x0a);
    if (end > 0 && buffered[end - 1] === 0x0d) {
      const text = end === 1 ? "" : LATIN1.decode(buffered.subarray(0, end - 1));
      buffered = buffered.subarray(end + 1);
      return text;
    }
    if (end !== -1 || buffered.length >= limit + 2) throw refuseWith("InvalidRequest", "The chunked body is malformed.");
    return null;
  }

  async function line(limit: number): Promise<string> {
    for (;;) {
      const text = bufferedLine(limit);
      if (text !== null) return text;
      if (!(await fill())) throw refuseWith("IncompleteBody");
    }
  }

  async function advance(claimed: string, next: Promise<string>): Promise<void> {
    signature = await next;
    if (claimed !== signature) throw refuseWith("SignatureDoesNotMatch", "A chunk or trailer signature does not match.");
  }

  let short = false;
  for (;;) {
    const header = (signatures ? /^([0-9a-fA-F]{1,16});chunk-signature=([0-9a-f]{64})$/ : /^([0-9a-fA-F]{1,16})$/)
      .exec(bufferedLine(MAX_CHUNK_HEADER_BYTES) ?? await line(MAX_CHUNK_HEADER_BYTES));
    if (!header) throw refuseWith("InvalidRequest", "The chunked body is malformed.");
    const size = parseInt(header[1], 16);
    if (size > remaining) throw refuseWith("IncompleteBody", "The body holds more bytes than x-amz-decoded-content-length says.");
    if (size > 0 && short) throw refuseWith("InvalidRequest", `Only the last chunk of a signed body may be under ${MIN_SIGNED_CHUNK_BYTES} bytes.`);
    short = signatures !== null && size < MIN_SIGNED_CHUNK_BYTES;
    remaining -= size;
    const hash = signatures && digesterOf("sha256");
    for (let left = size; left > 0;) {
      if (buffered.length === 0 && !(await fill())) throw refuseWith("IncompleteBody");
      const piece = buffered.subarray(0, Math.min(left, block.length - filled));
      buffered = buffered.subarray(piece.length);
      left -= piece.length;
      hash?.update(piece);
      block.set(piece, filled);
      filled += piece.length;
      const unread = remaining + left;
      if (filled === block.length && unread > 0) {
        yield block;
        block = new Uint8Array(Math.min(BLOCK_BYTES, unread));
        filled = 0;
      }
    }
    if (signatures && hash) await advance(header[2], signatures.signer.chunk(signature, hexOf(hash.digest())));
    if (size === 0) break;
    if ((bufferedLine(0) ?? await line(0)) !== "") throw refuseWith("InvalidRequest", "The chunked body is malformed.");
  }
  if (remaining > 0) throw refuseWith("IncompleteBody");

  const lines: string[] = [];
  for (let text = await line(MAX_TRAILER_BYTES); text !== ""; text = await line(MAX_TRAILER_BYTES)) {
    if (lines.push(text) > MAX_TRAILERS) throw refuseWith("MalformedTrailerError");
  }
  if (buffered.length > 0 || await fill()) throw refuseWith("InvalidRequest", "The chunked body goes on after its end.");
  const expected = trailer === null ? 0 : signatures ? 2 : 1;
  if (lines.length !== expected) throw refuseWith("MalformedTrailerError");
  if (trailer !== null) {
    const [value, signed] = lines.map((text, i) => {
      const match = /^([A-Za-z0-9-]+)[ \t]*:[ \t]*(.*?)[ \t]*$/.exec(text);
      if (match?.[1].toLowerCase() !== [trailer, TRAILER_SIGNATURE][i]) throw refuseWith("MalformedTrailerError");
      return match[2];
    });
    if (signatures) {
      const hash = digesterOf("sha256");
      hash.update(new TextEncoder().encode(`${trailer}:${value}\n`));
      await advance(signed, signatures.signer.trailer(signature, hexOf(hash.digest())));
    }
    options.onTrailer(value);
  }
  if (block.length > 0) yield block;
}

export type S3Body = PartBody & {
  hashes: ExactHashes;
  /** Why reading `stream` failed, when it was the body's fault. */
  refusal(): S3Error | null;
};

/** The body of a request that sends an object or a part. */
export async function openBody(request: Request, { header, payload, presigned, chunks }: AuthenticatedRequest): Promise<S3Result<S3Body>> {
  const mode = modeOf(payload);
  if (!mode) return refuse("InvalidArgument", "x-amz-content-sha256 must be UNSIGNED-PAYLOAD, a STREAMING payload type, or a valid sha256 value.");
  if (mode.kind === "chunked" && presigned) return refuse("InvalidRequest", "A presigned URL cannot sign a chunked body.");
  const size = declaredSize(header, mode);
  if (!size.ok) return size;
  const md5 = contentMd5(header);
  if (!md5.ok) return md5;
  const declared = declaredChecksum(header, mode);
  if (!declared.ok) return declared;

  let expected = declared.value;
  let refused: S3Error | null = null;
  const reader = (request.body ?? new Blob([]).stream() as ReadableStream<Uint8Array>).getReader();
  const pieces = mode.kind === "chunked"
    ? decodeChunks(reader, {
      size: size.value,
      signatures: mode.signed ? chunks : null,
      trailer: mode.trailer && expected ? checksumHeader(expected.algorithm) : null,
      onTrailer: (value) => { expected = expected && { ...expected, value }; },
    })
    : null;
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await (pieces?.next() ?? reader.read());
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) {
        if (e instanceof Refused) refused = e.reason;
        throw e;
      }
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });

  const hasher = createHasher();
  const sha256 = mode.kind === "hashed" ? digesterOf("sha256") : null;
  const checksum = expected && digesterOf(expected.algorithm);
  let seen = 0;
  let verified: Checksum | null = null;
  const { stream, refusal } = await verifiedStream<S3Error>(source, size.value, {
    update(bytes) {
      seen += bytes.length;
      hasher.update(bytes);
      sha256?.update(bytes);
      checksum?.update(bytes);
    },
    finish() {
      if (seen !== size.value) return s3Error("IncompleteBody");
      if (mode.kind === "hashed" && hexOf(sha256!.digest()) !== mode.sha256) return s3Error("XAmzContentSHA256Mismatch");
      if (md5.value !== null && base64Of(hasher.digest().md5) !== md5.value) return s3Error("BadDigest", "The Content-MD5 you specified did not match what we received.");
      if (!expected || !checksum) return null;
      const actual = base64Of(checksum.digest());
      if (actual !== expected.value) return s3Error("BadDigest", `The ${expected.algorithm.toUpperCase()} you specified did not match the calculated checksum.`);
      verified = { algorithm: expected.algorithm, value: actual };
      return null;
    },
  });
  return { ok: true, value: { stream, size: size.value, hashes: hashesOnceRead(hasher), checksum: () => verified, refusal: () => refused ?? refusal() } };
}

/** A small body, checked whole. */
export async function readBody(request: Request, auth: AuthenticatedRequest, maxBytes: number): Promise<S3Result<Uint8Array>> {
  const body = await openBody(request, auth);
  if (!body.ok) return body;
  const { stream, size, refusal } = body.value;
  if (size > maxBytes) {
    await stream.cancel().catch(() => undefined);
    return refuse("MaxMessageLengthExceeded");
  }
  try {
    return { ok: true, value: new Uint8Array(await new Response(stream).arrayBuffer()) };
  } catch (e) {
    const refused = refusal();
    if (refused) return { ok: false, error: refused };
    throw e;
  }
}

/** For an operation that takes no body: whether the request agrees that it sent none. */
export function bodyless(request: Request, { payload }: AuthenticatedRequest): S3Error | null {
  if (payload !== EMPTY_SHA256 && payload !== "UNSIGNED-PAYLOAD") return s3Error("XAmzContentSHA256Mismatch");
  const length = request.headers.get("Content-Length");
  return length === null || length === "0" ? null : s3Error("InvalidRequest", "This operation takes no request body.");
}
