import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { compatFixture } from "./gcs-fixture";
import { testKeyRing } from "./key-ring";
import type { Deps } from "../../core/types";
import type { ServiceRole } from "../../core/auth/types";
import { parseKeyRing } from "../../core/auth/key-ring";
import { issueAccessKey, secretBox } from "../../core/compat/access-key";
import type { BucketName, CredentialId } from "../../core/compat/model";
import { s3App, type CompatS3Config } from "../../core/compat/s3/app";

export const S3_HOST = "s3.example.test";
export const S3 = `https://${S3_HOST}`;
export const S3_REGION = "eu-test-1";

export type S3Key = { accessKeyId: string; secretAccessKey: string };

export type S3Request = {
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  /** Sent in place of the body that was signed. */
  sent?: string;
  signedAt?: number;
  region?: string;
  presign?: number;
  change?(request: Request): Request;
};

export const timestamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");

export const sha256Hex = (body: string | Uint8Array) => createHash("sha256").update(body).digest("hex");

/** Signs with an implementation of Signature Version 4 that is not the server's. */
export async function signS3(key: S3Key, method: string, path: string, opts: S3Request = {}): Promise<Request> {
  const url = new URL(`${S3}${path}`);
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.presign !== undefined) url.searchParams.set("X-Amz-Expires", String(opts.presign));
  else headers["x-amz-content-sha256"] ??= sha256Hex(opts.body ?? "");
  const signed = await new AwsClient({ ...key, service: "s3", region: opts.region ?? S3_REGION }).sign(url.toString(), {
    method, headers, body: opts.body,
    aws: { signQuery: opts.presign !== undefined, ...(opts.signedAt !== undefined && { datetime: timestamp(opts.signedAt) }) },
  });
  const body = opts.sent ?? opts.body;
  const sent = new Headers(signed.headers);
  if (!["GET", "HEAD"].includes(method) && !sent.has("Content-Length")) sent.set("Content-Length", String(body === undefined ? 0 : Buffer.byteLength(body)));
  const request = new Request(signed.url, { method, headers: sent, body });
  return opts.change ? opts.change(request) : request;
}

export async function s3Fixture(over: Partial<CompatS3Config> = {}, deps: Partial<Deps> = {}) {
  const f = await compatFixture(deps);
  const secrets = secretBox(parseKeyRing("COMPAT_SECRET_KEYS", testKeyRing("a")));
  const config: CompatS3Config = { host: S3_HOST, region: S3_REGION, secrets, deletesPerRequest: 1000, ...over };
  const app = s3App(f.deps, config, "https://serve.example.test");
  async function keyFor(role: ServiceRole = "editor", bucket = "media", projectId = "p1"): Promise<S3Key> {
    const { key, secretAccessKey } = await issueAccessKey(
      { projectId, bucket: bucket as BucketName, role, label: null, createdBy: "u1", now: Date.now() }, secrets,
    );
    if (!(await f.compat.accessKeys.insert(key))) throw new Error("no such bucket");
    return { accessKeyId: key.id, secretAccessKey };
  }
  const key = await keyFor();
  const send = async (method: string, path: string, opts: S3Request = {}, as: S3Key = key) => app.fetch(await signS3(as, method, path, opts));
  const revoke = (k: S3Key) => f.compat.accessKeys.revoke("p1", k.accessKeyId as CredentialId, Date.now());
  return { ...f, s3: app, key, keyFor, send, revoke };
}

export type S3Fixture = Awaited<ReturnType<typeof s3Fixture>>;

export const codeOf = async (res: Response) => `${res.status} ${/<Code>(.*?)<\/Code>/.exec(await res.text())?.[1] ?? ""}`.trim();
