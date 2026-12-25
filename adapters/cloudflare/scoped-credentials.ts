import { SignJWT } from "jose";
import { bytesToHex } from "../../core/asset/integrity";
import { grantFolders, type RunGrant } from "../../core/container/grant";
import { objectStoreEnv, type ObjectStoreCredentials } from "./container-env";

const READ = ["GetObject", "HeadObject"];
/** What the extractor's S3 client asks for (container/archive-extractor/r2.go). It never lists or copies. */
const READ_AND_WRITE = [
  ...READ, "PutObject", "DeleteObject",
  "CreateMultipartUpload", "UploadPart", "CompleteMultipartUpload", "AbortMultipartUpload",
];

/** `<account>.r2.cloudflarestorage.com`, or with a jurisdiction such as `eu` after the account. */
const R2_HOST = /^([0-9a-f]{32})(\.[a-z]+)?\.r2\.cloudflarestorage\.com$/;

export interface Scope {
  actions: string[];
  paths: { prefixPaths?: string[]; objectPaths?: string[] };
  /** Unix seconds. */
  issuedAt: number;
  expiresAt: number;
}

export function scopedCredentialsOn(setting: string | undefined): boolean {
  if (setting === "true") return true;
  if (!setting || setting === "false") return false;
  throw new Error('R2_SCOPED_CREDENTIALS must be "true" or "false"');
}

/**
 * Object store environment for one run, with temporary keys for its own objects
 * that end with its grant. One key has the same rights on every object it
 * names, so an extraction gets a second one that only reads the archive.
 */
export async function scopedObjectStoreEnv(parent: ObjectStoreCredentials, grant: RunGrant, nowMs: number): Promise<Record<string, string>> {
  const life = { issuedAt: Math.floor(nowMs / 1000), expiresAt: grant.expiresAt };
  const source = await temporaryCredentials(parent, { ...life, actions: READ, paths: { objectPaths: [grant.sourceKey] } });
  const prefixPaths = grantFolders(grant);
  if (prefixPaths.length === 0) {
    return { ...objectStoreEnv({ ...parent, ...source }), OBJECT_STORE_SESSION_TOKEN: source.sessionToken };
  }
  const output = await temporaryCredentials(parent, { ...life, actions: READ_AND_WRITE, paths: { prefixPaths } });
  return {
    ...objectStoreEnv({ ...parent, ...output }),
    OBJECT_STORE_SESSION_TOKEN: output.sessionToken,
    OBJECT_STORE_SOURCE_SECRET_ACCESS_KEY: source.secretAccessKey,
    OBJECT_STORE_SOURCE_SESSION_TOKEN: source.sessionToken,
  };
}

/** https://developers.cloudflare.com/r2/examples/authenticate-r2-temp-credentials/ */
export async function temporaryCredentials(
  parent: ObjectStoreCredentials,
  { actions, paths, issuedAt, expiresAt }: Scope,
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string }> {
  const { protocol, host } = URL.canParse(parent.endpoint) ? new URL(parent.endpoint) : { protocol: "", host: "" };
  const account = R2_HOST.exec(host)?.[1];
  if (!account || protocol !== "https:") {
    throw new Error("R2_SCOPED_CREDENTIALS needs R2_S3_ENDPOINT to be https://<account ID>.r2.cloudflarestorage.com");
  }
  const jwt = await new SignJWT({
    bucket: parent.bucket,
    actions,
    paths: { prefixPaths: paths.prefixPaths ?? [], objectPaths: paths.objectPaths ?? [] },
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(account)
    .setIssuer(parent.accessKeyId)
    .setAudience(host)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(parent.secretAccessKey));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(jwt));
  return {
    accessKeyId: parent.accessKeyId,
    secretAccessKey: bytesToHex(digest),
    sessionToken: btoa(`jwt/${jwt}`),
  };
}
