import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { encode } from "../s3/client";
import { denied, invalid, Refusal } from "./refusal";

/** A client of the gateway is a machine on the same network, so its clock is close. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const EMPTY_SHA256 = createHash("sha256").digest("hex");
const UNSIGNED = "UNSIGNED-PAYLOAD";

const AUTHORIZATION =
  /^AWS4-HMAC-SHA256 Credential=([^/,\s]+)\/(\d{8})\/auto\/s3\/aws4_request, ?SignedHeaders=([a-z0-9-]+(?:;[a-z0-9-]+)*), ?Signature=([0-9a-f]{64})$/;

/** Every header the gateway understands. A signed one it does not know would be ignored in silence. */
const KNOWN_HEADERS = new Set([
  "accept-encoding",
  "amz-sdk-invocation-id",
  "amz-sdk-request",
  "content-encoding",
  "content-length",
  "content-type",
  "host",
  "range",
  "user-agent",
  "x-amz-content-sha256",
  "x-amz-date",
  "x-amz-meta-original-size",
]);
/** The gateway acts on these, so they count only when signed. */
const SIGNED_WHEN_PRESENT = ["content-encoding", "content-type", "range"];

export type IncomingRequest = {
  method: string;
  /** Still encoded, exactly as received: parsing it as a URL would resolve dot segments. */
  path: string;
  query: string;
  headers: Headers;
};

/** SHA-256 of the body in hex, or null where the client left the body to TLS. */
export type PayloadHash = string | null;

export type SignedRequest = {
  accessKeyId: string;
  path: string;
  params: ReadonlyMap<string, string>;
  payloadHash: PayloadHash;
  isSignedWith(secretAccessKey: string): boolean;
};

/** Reads an S3 request signed in its headers. Nothing in it is proven until `isSignedWith` says so. */
export function parseSignedRequest(request: IncomingRequest, rules: { nowMs: number; allowUnsignedPayload: boolean }): SignedRequest {
  const { method, path, headers } = request;
  const authorization = AUTHORIZATION.exec(headers.get("authorization") ?? "");
  if (!authorization) throw denied("a header signature for region auto and service s3 is required");
  const [, accessKeyId, day, signedHeaders, signature] = authorization;

  const names = signedHeaders.split(";");
  requireSigned(headers, new Set(names));

  const date = headers.get("x-amz-date") ?? "";
  const sentAt = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(date);
  if (!sentAt || date.slice(0, 8) !== day) throw denied("the request date is missing or does not match its credential");
  const [year, month, dayOfMonth, hour, minute, second] = sentAt.slice(1).map(Number);
  const skew = Math.abs(rules.nowMs - Date.UTC(year, month - 1, dayOfMonth, hour, minute, second));
  if (skew > MAX_CLOCK_SKEW_MS) throw new Refusal(403, "RequestTimeTooSkewed", "the request date is too far from the server's time");

  const params = parseQuery(request.query);
  const contentHash = headers.get("x-amz-content-sha256") ?? "";
  const payloadHash = parsePayloadHash(contentHash, rules.allowUnsignedPayload);
  if (payloadHash === null && headers.has("content-length") && !names.includes("content-length")) {
    throw denied("the length of an unsigned body must be signed");
  }

  const canonicalRequest = [
    method,
    path,
    [...params].map(([name, value]) => `${encode(name)}=${encode(value)}`).sort().join("&"),
    ...names.map((name) => `${name}:${(headers.get(name) ?? "").trim().replace(/ +/g, " ")}`),
    "",
    signedHeaders,
    contentHash,
  ].join("\n");
  const scope = `${day}/auto/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");

  return {
    accessKeyId,
    path,
    params,
    payloadHash,
    isSignedWith(secretAccessKey) {
      const key = [day, "auto", "s3", "aws4_request"].reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
      return timingSafeEqual(hmac(key, stringToSign), Buffer.from(signature, "hex"));
    },
  };
}

function hmac(key: string | Buffer, text: string): Buffer {
  return createHmac("sha256", key).update(text).digest();
}

function requireSigned(headers: Headers, signed: ReadonlySet<string>): void {
  for (const name of signed) {
    if (!KNOWN_HEADERS.has(name)) throw denied("the request has a signed header that is not supported");
    if (!headers.has(name)) throw denied("a signed header is missing");
  }
  const required = ["host", "x-amz-date", "x-amz-content-sha256", ...SIGNED_WHEN_PRESENT.filter((name) => headers.has(name))];
  if (required.some((name) => !signed.has(name))) throw denied("a header the request depends on is not signed");
  // Copy sources, ACLs, checksums, session tokens and the like.
  for (const name of headers.keys()) {
    if (name.startsWith("x-amz-") && !KNOWN_HEADERS.has(name)) throw denied("the request has an x-amz header that is not supported");
    if (name.startsWith("x-amz-") && !signed.has(name)) throw denied("an x-amz header is not signed");
  }
}

function parsePayloadHash(value: string, allowUnsigned: boolean): PayloadHash {
  if (/^[0-9a-f]{64}$/.test(value)) return value;
  if (value === UNSIGNED && allowUnsigned) return null;
  throw denied("the request must sign the SHA-256 of its body");
}

function parseQuery(query: string): ReadonlyMap<string, string> {
  const params = new Map<string, string>();
  for (const pair of query === "" ? [] : query.split("&")) {
    const equals = pair.indexOf("=");
    const [name, value] = equals === -1 ? [pair, ""] : [pair.slice(0, equals), pair.slice(equals + 1)];
    const decoded = [decodeStrictly(name), decodeStrictly(value)] as const;
    if (params.has(decoded[0])) throw invalid("a query parameter is repeated");
    params.set(...decoded);
  }
  return params;
}

/** Only the one encoding a signature is computed over, so that no two spellings mean the same. */
export function decodeStrictly(text: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    throw invalid("the URL is not encoded correctly");
  }
  if (encode(decoded) !== text) throw invalid("the URL is not encoded correctly");
  return decoded;
}

/** `chunks`, whose last one is held back until the whole body is known to match `expected`. */
export async function* verifiedBody(
  chunks: AsyncIterable<Uint8Array>,
  expected: PayloadHash,
  beforeLast?: () => Promise<void>,
): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let held: Uint8Array | undefined;
  for await (const chunk of chunks) {
    if (held) yield held;
    hash.update(chunk);
    held = chunk;
  }
  if (expected !== null && hash.digest("hex") !== expected) {
    throw new Refusal(400, "XAmzContentSHA256Mismatch", "the body does not match its signed SHA-256");
  }
  await beforeLast?.();
  if (held) yield held;
}

export function isEmptyPayload(payloadHash: PayloadHash): boolean {
  return payloadHash === null || payloadHash === EMPTY_SHA256;
}
