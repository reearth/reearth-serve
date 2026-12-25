import { parseBucketName, type BucketName } from "./model";
import { parseSecureUrl } from "./upstream";

/**
 * `COMPAT_ARCHIVE_NOTICE`: `{"url", "audience", "projectId", "bucket",
 * "messageType", "metadataKey", "idField"}`. `metadataKey` is the object
 * metadata that holds the application's own id for the object, and `idField`
 * the name that id is sent under.
 */
export type NoticeSettings = {
  url: string; audience: string; projectId: string; bucket: BucketName; messageType: string; metadataKey: string; idField: string;
};

export type NoticeKey = { kid: string; privateJwk: JsonWebKey; publicJwk: JsonWebKey & { kid: string } };

export type NoticeConfig = NoticeSettings & {
  /** The GCS API's origin, which also serves the key set. */
  issuer: string;
  /** Who the token says the caller is, as a push subscription's service account. */
  email: string;
  /** The first signs. The rest are only published, for a rotation. */
  keys: [NoticeKey, ...NoticeKey[]];
};

export const JWKS_PATH = "/.well-known/jwks.json";

const NOTICE = "COMPAT_ARCHIVE_NOTICE";
const KEY = "COMPAT_NOTICE_KEY";
const FIELDS = ["url", "audience", "projectId", "bucket", "messageType", "metadataKey", "idField"] as const;
const RSA_PRIVATE = ["n", "e", "d", "p", "q", "dp", "dq", "qi"] as const;
const MAX_KEYS = 3;
const MIN_MODULUS_BASE64URL = 342;

/** Null when both are unset. One without the other, or anything malformed, stops the runtime from starting. */
export function parseNoticeConfig(raw: { notice: string | undefined; key: string | undefined }, apiOrigin: string | null): NoticeConfig | null {
  if (!raw.notice && !raw.key) return null;
  if (!raw.notice || !raw.key) throw new Error(`${NOTICE} and ${KEY} are set together or not at all`);
  if (!apiOrigin) throw new Error(`${NOTICE} needs COMPAT_GCS_HOST, which serves the public key`);
  return { ...parseSettings(raw.notice), keys: parseKeys(raw.key), issuer: apiOrigin, email: `archive-notice@${new URL(apiOrigin).hostname}` };
}

function parseObject(setting: string, raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${setting}: not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${setting}: expected an object`);
  return parsed as Record<string, unknown>;
}

function parseSettings(raw: string): NoticeSettings {
  const given = parseObject(NOTICE, raw);
  if (Object.keys(given).some((field) => !(FIELDS as readonly string[]).includes(field))) throw new Error(`${NOTICE}: has a field other than ${FIELDS.join(", ")}`);
  const [url, audience, projectId, rawBucket, messageType, metadataKey, idField] = FIELDS.map((field) => {
    const text = given[field];
    if (typeof text !== "string" || text.trim() === "") throw new Error(`${NOTICE}: ${field} is missing`);
    return text;
  });
  const bucket = parseBucketName(rawBucket);
  if (!bucket) throw new Error(`${NOTICE}: bucket is not a bucket name`);
  if (!parseSecureUrl(url)) throw new Error(`${NOTICE}: url must be https, or http on localhost, with no credentials or fragment`);
  if (idField === "type" || idField === "status") throw new Error(`${NOTICE}: idField is a field the notice already has`);
  return { url, audience, projectId, bucket, messageType, metadataKey, idField };
}

function parseKeys(raw: string): NoticeConfig["keys"] {
  const { keys } = parseObject(KEY, raw);
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_KEYS) throw new Error(`${KEY}: expected {"keys": [...]} with 1 to ${MAX_KEYS} private RSA keys`);
  const parsed = keys.map(parseKey);
  if (new Set(parsed.map((key) => key.kid)).size !== parsed.length) throw new Error(`${KEY}: two keys have one kid`);
  return parsed as NoticeConfig["keys"];
}

function parseKey(value: unknown, index: number): NoticeKey {
  const refuse = (detail: string) => new Error(`${KEY}: key ${index + 1} ${detail}`);
  if (typeof value !== "object" || value === null) throw refuse("is not a JWK");
  const jwk = value as Record<string, unknown>;
  if (jwk.kty !== "RSA" || (jwk.alg !== undefined && jwk.alg !== "RS256")) throw refuse("is not an RSA key for RS256");
  const { kid } = jwk;
  if (typeof kid !== "string" || !/^[\x21-\x7e]{1,128}$/.test(kid)) throw refuse("has no kid");
  const parts = Object.fromEntries(RSA_PRIVATE.map((name) => {
    const part = jwk[name];
    if (typeof part !== "string" || !/^[A-Za-z0-9_-]+$/.test(part)) throw refuse("is not a complete private key");
    return [name, part];
  })) as Record<(typeof RSA_PRIVATE)[number], string>;
  if (parts.n.length < MIN_MODULUS_BASE64URL) throw refuse("is shorter than 2048 bits");
  const { n, e } = parts;
  return { kid, privateJwk: { kty: "RSA", alg: "RS256", ...parts }, publicJwk: { kty: "RSA", alg: "RS256", use: "sig", kid, n, e } };
}

export function publicKeySet({ keys }: Pick<NoticeConfig, "keys">): { keys: JsonWebKey[] } {
  return { keys: keys.map((key) => key.publicJwk) };
}
