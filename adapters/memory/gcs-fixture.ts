import { expect } from "vitest";
import { SignJWT, importPKCS8 } from "jose";
import { fixture } from "./fixture";
import { MemoryProjectStore } from "./site-fixture";
import type { Deps } from "../../core/types";
import { issueCredential, type KeyFile } from "../../core/compat/credential";
import type { BucketName } from "../../core/compat/model";
import type { ServiceRole } from "../../core/auth/types";
import { canonicalRequest, objectPathOf, parseSignedUrl } from "../../core/compat/gcs/signed-url";

export const API_HOST = "storage.example.test";
export const API = `https://${API_HOST}`;

export async function compatFixture(overrides: Partial<Deps> = {}) {
  const projects = new MemoryProjectStore();
  await projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  const f = await fixture({ projects, compatApiHost: API_HOST, compatObjectsHost: "objects.example.test", ...overrides });
  for (const name of ["media", "other"]) {
    await f.compat.insertBucket({ name: name as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  }
  return f;
}

export type Fixture = Awaited<ReturnType<typeof compatFixture>>;

export async function keyFor(f: Fixture, role: ServiceRole = "viewer", bucket = "media"): Promise<KeyFile> {
  const { credential, keyFile } = await issueCredential({
    projectId: "p1", bucket: bucket as BucketName, role, label: null, createdBy: "u1", apiOrigin: API, now: Date.now(),
  });
  await f.compat.insertCredential(credential);
  return keyFile;
}

export async function assertion(keyFile: KeyFile, aud = keyFile.token_uri): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ scope: "https://www.googleapis.com/auth/devstorage.full_control" })
    .setProtectedHeader({ alg: "RS256", kid: keyFile.private_key_id, typ: "JWT" })
    .setIssuer(keyFile.client_email)
    .setAudience(aud)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(await importPKCS8(keyFile.private_key, "RS256"));
}

export function onApi(f: Fixture, path: string, init: RequestInit = {}) {
  return f.app.request(`${API}${path}`, { ...init, headers: { Host: API_HOST, ...init.headers } });
}

export async function accessToken(f: Fixture, keyFile: KeyFile): Promise<string> {
  const res = await onApi(f, "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await assertion(keyFile) }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { access_token: string; token_type: string; expires_in: number };
  expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
  return body.access_token;
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";

export function postToken(f: Fixture, form: Record<string, string>) {
  return onApi(f, "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
}

export async function issuedAhead(keyFile: KeyFile, aud: string): Promise<string> {
  const iat = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 3600;
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: keyFile.private_key_id })
    .setIssuer(keyFile.client_email).setAudience(aud)
    .setIssuedAt(iat).setExpirationTime(iat + 3600)
    .sign(await importPKCS8(keyFile.private_key, "RS256"));
}

export function multipart(metadata: Record<string, unknown>, media: string, boundary = "b88f") {
  return {
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body: `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\n\r\n`
      + `--${boundary}\r\nContent-Type: text/plain\r\n\r\n${media}\r\n--${boundary}--\r\n`,
  };
}

export const GO_LIST_PARAMS = "alt=json&delimiter=&endOffset=&includeFoldersAsPrefixes=false&includeTrailingDelimiter=false"
  + "&matchGlob=&pageToken=&prettyPrint=false&projection=full&startOffset=&versions=false";

export type SignOptions = {
  method?: string; path?: string; contentType?: string; contentEncoding?: string; expires?: number; signedAt?: number;
  headers?: Record<string, string>;
};

export const timestampOf = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export async function signedUrl(keyFile: KeyFile, opts: SignOptions = {}): Promise<string> {
  const timestamp = timestampOf(opts.signedAt ?? Date.now());
  const signedHeaders = ["content-encoding", "content-type", "host"].filter((h) =>
    h === "host" || (h === "content-type" ? opts.contentType : opts.contentEncoding) !== undefined)
    .concat(Object.keys(opts.headers ?? {})).sort();
  const url = new URL(`${API}${opts.path ?? "/media/assets/ab/signed.txt"}`);
  const scope = `${timestamp.slice(0, 8)}/auto/storage/goog4_request`;
  for (const [k, v] of Object.entries({
    "X-Goog-Algorithm": "GOOG4-RSA-SHA256",
    "X-Goog-Credential": `${keyFile.client_email}/${scope}`,
    "X-Goog-Date": timestamp,
    "X-Goog-Expires": String(opts.expires ?? 900),
    "X-Goog-SignedHeaders": signedHeaders.join(";"),
    "x-app-workspace": "ws1",
    "x-app-project": "p1",
    "x-app-public": "true",
  })) url.searchParams.set(k, v);
  const headers = new Headers(opts.headers);
  if (opts.contentType) headers.set("Content-Type", opts.contentType);
  if (opts.contentEncoding) headers.set("Content-Encoding", opts.contentEncoding);
  const claim = { ...parseSignedUrl(new URL(`${url}&X-Goog-Signature=00`))!, signedHeaders };
  const canonical = canonicalRequest({ method: opts.method ?? "PUT", url, headers }, claim, { apiHost: API_HOST, objectPath: objectPathOf(url.pathname)! });
  const digest = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical))).toString("hex");
  const key = await crypto.subtle.importKey(
    "pkcs8", Buffer.from(keyFile.private_key.replace(/-----[^-]+-----|\s/g, ""), "base64"),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(
    ["GOOG4-RSA-SHA256", timestamp, scope, digest].join("\n"),
  ));
  url.searchParams.set("X-Goog-Signature", Buffer.from(signature).toString("hex"));
  return url.toString();
}
