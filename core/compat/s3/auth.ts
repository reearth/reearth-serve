import type { KeyId } from "../../auth/key-ring";
import type { ServicePrincipal } from "../../auth/types";
import { constantTimeEqual } from "../../access/password";
import { accessKeyPrincipal, type AccessKey, type AccessKeyStore, type SecretBox } from "../access-key";
import type { BucketName, CredentialId } from "../model";
import { refuse, type S3Result } from "./errors";
import {
  ALGORITHM, canonicalRequest, parseTimestamp, SIGNATURE_PARAM, signerOf, type Signer, type SigningScope,
} from "./sigv4";
import { parseQuery, type QueryPair } from "./uri";

export type S3AuthConfig = {
  /** The host clients sign: the configured one (`signedHostOf`), never the received Host header. */
  signedHost: string;
  region: string;
  keys: Pick<AccessKeyStore, "find">;
  secrets: SecretBox;
  now: number;
};

export type AuthenticatedRequest = {
  service: ServicePrincipal;
  /** The query without what authenticated the request or was read as a header. */
  query: QueryPair[];
  /** A header, or the signed query parameter a presigner moved it to. */
  header(name: string): string | null;
  /** Every `x-amz-*` name `header` answers, and a header that sets an ACL in Cloud Storage's form, which no operation reads. */
  amzHeaders: string[];
  /** `x-amz-content-sha256` as signed. */
  payload: string;
  presigned: boolean;
  /** Continues from the request's signature to its chunks. */
  chunks: { seed: string; signer: Signer };
};

const MAX_SKEW_MS = 15 * 60 * 1000;
const MAX_EXPIRES_SECONDS = 7 * 24 * 3600;
const MAX_SIGNED_HEADERS = 100;
const MAX_QUERY_PAIRS = 200;
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
const GCS_ACL = /^x-goog-(acl|grant-.*)$/;

const PARAMS = {
  algorithm: "X-Amz-Algorithm", credential: "X-Amz-Credential", date: "X-Amz-Date", expires: "X-Amz-Expires",
  signedHeaders: "X-Amz-SignedHeaders", signature: SIGNATURE_PARAM, payload: "X-Amz-Content-Sha256", token: "X-Amz-Security-Token",
} as const;
const PARAM_NAMES = new Set(Object.values(PARAMS).map((name) => name.toLowerCase()));

type Claim = {
  accessKeyId: string;
  scope: SigningScope;
  signedHeaders: string[];
  signature: string;
  timestamp: string;
  signedAt: number;
};

type Malformed = "AuthorizationHeaderMalformed" | "AuthorizationQueryParametersError";

function parseClaim(
  raw: { credential: string; signedHeaders: string; signature: string; timestamp: string }, region: string, malformed: Malformed,
): S3Result<Claim> {
  const credential = /^([A-Za-z0-9]{1,128})\/(\d{8})\/([a-z0-9-]{1,64})\/([a-z0-9-]{1,64})\/([a-z0-9_]{1,64})$/.exec(raw.credential);
  if (!credential) return refuse(malformed, "The Credential is mal-formed; expecting <access key>/<date>/<region>/s3/aws4_request.");
  const [, accessKeyId, date, claimedRegion, service, terminator] = credential;
  if (claimedRegion !== region) return refuse(malformed, `The region '${claimedRegion}' is wrong; expecting '${region}'.`);
  if (service !== "s3" || terminator !== "aws4_request") return refuse(malformed, "The credential scope must end in s3/aws4_request.");
  const signedAt = parseTimestamp(raw.timestamp);
  if (signedAt === null) return refuse(malformed, "The request date must be in the form yyyyMMddTHHmmssZ.");
  if (raw.timestamp.slice(0, 8) !== date) return refuse(malformed, "The credential's date is not the request's date.");
  if (!/^[0-9a-f]{64}$/.test(raw.signature)) return refuse(malformed, "The Signature is mal-formed.");
  const signedHeaders = raw.signedHeaders.split(";");
  const wellFormed = signedHeaders.length <= MAX_SIGNED_HEADERS
    && signedHeaders.every((name, i) => /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) && (i === 0 || signedHeaders[i - 1] < name));
  if (!wellFormed) return refuse(malformed, "SignedHeaders must be lower-case names in order, each once.");
  if (!signedHeaders.includes("host")) return refuse(malformed, "The host header must be signed.");
  return { ok: true, value: { accessKeyId, scope: { date, region }, signedHeaders, signature: raw.signature, timestamp: raw.timestamp, signedAt } };
}

function headerClaim(authorization: string, headers: Headers, region: string): S3Result<Claim> {
  const match = /^AWS4-HMAC-SHA256\s+Credential=([^,\s]+)\s*,\s*SignedHeaders=([^,\s]+)\s*,\s*Signature=([^,\s]+)\s*$/.exec(authorization);
  if (!match) return refuse("AuthorizationHeaderMalformed");
  const [, credential, signedHeaders, signature] = match;
  return parseClaim(
    { credential, signedHeaders, signature, timestamp: headers.get("x-amz-date") ?? "" }, region, "AuthorizationHeaderMalformed",
  );
}

function queryClaim(query: Map<string, string>, region: string): S3Result<Claim & { expires: number }> {
  const malformed = "AuthorizationQueryParametersError";
  const [algorithm, credential, timestamp, expires, signedHeaders, signature] = [
    PARAMS.algorithm, PARAMS.credential, PARAMS.date, PARAMS.expires, PARAMS.signedHeaders, PARAMS.signature,
  ].map((name) => query.get(name));
  if (credential === undefined || timestamp === undefined || expires === undefined || signedHeaders === undefined || signature === undefined) {
    return refuse(malformed, "Query-string authentication requires the Algorithm, Credential, Signature, Date, SignedHeaders and Expires parameters.");
  }
  if (algorithm !== ALGORITHM) return refuse(malformed, `X-Amz-Algorithm only supports ${ALGORITHM}.`);
  if (!/^\d{1,6}$/.test(expires) || Number(expires) < 1 || Number(expires) > MAX_EXPIRES_SECONDS) {
    return refuse(malformed, `X-Amz-Expires must be between 1 and ${MAX_EXPIRES_SECONDS} seconds.`);
  }
  const claim = parseClaim({ credential, signedHeaders, signature, timestamp }, region, malformed);
  return claim.ok ? { ok: true, value: { ...claim.value, expires: Number(expires) } } : claim;
}

/** A client signs the host without its scheme's default port. */
export function signedHostOf(host: string, protocol: string): string {
  return host.replace(protocol === "https:" ? /:443$/ : /:80$/, "");
}

const DECOY_ID = "SERVEDECOY" as CredentialId;

/** Stands in for a key that does not exist, so that an unknown key does a wrong signature's work. */
function decoyKey(id: KeyId): AccessKey {
  return {
    id: DECOY_ID, projectId: "", bucket: "" as BucketName, role: "viewer", secret: { keyRingId: id, bytes: new Uint8Array(71) },
    label: null, createdBy: "", createdAt: 0, revokedAt: 0,
  };
}

/**
 * Who signed a request, or why nobody did. A key that is unknown, revoked or
 * signs wrongly gets one answer. Everything checked before the key is looked
 * up depends on the request and the configuration alone.
 */
export async function authenticate(request: Request, config: S3AuthConfig): Promise<S3Result<AuthenticatedRequest>> {
  const url = new URL(request.url);
  const { headers } = request;
  const pairs = parseQuery(url.search);
  if (!pairs || pairs.length > MAX_QUERY_PAIRS) return refuse("InvalidArgument", "The query string is malformed.");

  const amzQuery = new Map<string, string>();
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (!lower.startsWith("x-amz-")) continue;
    if (amzQuery.has(lower)) return refuse("InvalidArgument", `The query parameter ${name} may be given once.`);
    amzQuery.set(lower, value);
  }
  const auth = new Map(pairs.filter(([name]) => PARAM_NAMES.has(name.toLowerCase())));
  const authorization = headers.get("Authorization");
  const legacyQuery = pairs.some(([name]) => name === "AWSAccessKeyId" || name === "Signature");
  if (authorization === null && auth.size === 0 && !legacyQuery) return refuse("AccessDenied");
  if (authorization !== null && (auth.size > 0 || legacyQuery)) return refuse("InvalidArgument", "Only one auth mechanism is allowed.");
  if (legacyQuery || (authorization !== null && !authorization.startsWith(`${ALGORITHM} `))) {
    return refuse("InvalidRequest", `The authorization mechanism you have provided is not supported. Please use ${ALGORITHM}.`);
  }
  if (headers.has("x-amz-security-token") || amzQuery.has(PARAMS.token.toLowerCase())) {
    return refuse("InvalidRequest", "Session tokens are not supported.");
  }

  const presigned = authorization === null;
  const parsed = presigned ? queryClaim(auth, config.region) : headerClaim(authorization, headers, config.region);
  if (!parsed.ok) return parsed;
  const claim: Claim & { expires?: number } = parsed.value;
  if (claim.signedAt - config.now > MAX_SKEW_MS) return refuse(presigned ? "AccessDenied" : "RequestTimeTooSkewed", presigned ? "Request is not valid yet." : undefined);
  if (claim.expires === undefined ? config.now - claim.signedAt > MAX_SKEW_MS : config.now > claim.signedAt + claim.expires * 1000) {
    return refuse(presigned ? "AccessDenied" : "RequestTimeTooSkewed", presigned ? "Request has expired." : undefined);
  }

  const received = [...headers.keys()].map((name) => name.toLowerCase()).filter((name) => name.startsWith("x-amz-") || GCS_ACL.test(name));
  const unsigned = received.find((name) => !claim.signedHeaders.includes(name));
  if (unsigned) return refuse("AccessDenied", `There were headers present in the request which were not signed: ${unsigned}.`);
  const hoisted = new Map([...amzQuery].filter(([name]) => !PARAM_NAMES.has(name)));
  const twice = [...amzQuery.keys()].find((name) => headers.has(name));
  if (twice) return refuse("InvalidArgument", `${twice} was given as a header and as a query parameter.`);
  const payload = headers.get("x-amz-content-sha256") ?? amzQuery.get(PARAMS.payload.toLowerCase()) ?? (presigned ? UNSIGNED_PAYLOAD : null);
  if (payload === null) return refuse("InvalidRequest", "Missing required header for this request: x-amz-content-sha256.");

  const key = await config.keys.find(claim.accessKeyId as CredentialId) ?? decoyKey(config.secrets.active);
  const secret = await config.secrets.open(key.secret, key);
  if (secret === null && key.id !== DECOY_ID) console.error(JSON.stringify({ event: "compat_secret_unreadable", accessKeyId: key.id, keyRingId: key.secret.keyRingId }));
  const signer = await signerOf(secret ?? DECOY_ID, claim.timestamp, claim.scope);
  const matches = async (acceptEncoding: string | null) => {
    const canonical = canonicalRequest({
      method: request.method, rawPath: url.pathname, query: pairs,
      header(name) {
        if (name === "host") return config.signedHost;
        if (name === "accept-encoding") return acceptEncoding;
        // The AWS CLI signs a length of 0, which a runtime drops from a request without a body.
        if (name === "content-length" && request.body === null) return headers.get(name) ?? "0";
        return headers.get(name);
      },
    }, claim.signedHeaders, payload);
    return canonical !== null && constantTimeEqual(await signer.request(canonical), claim.signature);
  };
  const signed = await matches(headers.get("accept-encoding")) || await matches(originalAcceptEncoding(request));
  if (!signed || secret === null || key.revokedAt !== null) return refuse("SignatureDoesNotMatch");

  return {
    ok: true,
    value: {
      service: accessKeyPrincipal(key),
      query: pairs.filter(([name]) => !name.toLowerCase().startsWith("x-amz-")),
      header: (name) => headers.get(name) ?? hoisted.get(name.toLowerCase()) ?? null,
      amzHeaders: [...received, ...hoisted.keys()],
      payload,
      presigned,
      chunks: { seed: claim.signature, signer },
    },
  };
}

/** Cloudflare's edge rewrites Accept-Encoding, which some SDKs sign, and hands over what the client sent here. */
function originalAcceptEncoding(request: Request): string | null {
  const { cf } = request as Request & { cf?: { clientAcceptEncoding?: string } };
  return cf?.clientAcceptEncoding ?? null;
}
