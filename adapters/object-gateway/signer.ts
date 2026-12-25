import { createHash, createHmac } from "node:crypto";
import type { S3KeyPair } from "../../core/container/grant";

export type RawRequest = {
  method: string;
  /** Sent and signed exactly as written. */
  target: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
};

export type SigningOptions = {
  now?: number;
  region?: string;
  payloadHash?: string;
  /** Headers sent without being signed. */
  unsigned?: Record<string, string>;
};

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest();

/** Signs a request for tests, which need targets that a client library would correct. */
export function signedHeaders(pair: S3KeyPair, request: RawRequest, host: string, options: SigningOptions = {}): Record<string, string> {
  const { region = "auto", now = Date.now() } = options;
  const date = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = date.slice(0, 8);
  const payloadHash = options.payloadHash ?? sha256(request.body ?? "");
  const headers: Record<string, string> = { host, "x-amz-content-sha256": payloadHash, "x-amz-date": date, ...request.headers };
  if (request.body !== undefined) headers["content-length"] ??= String(Buffer.byteLength(request.body));
  const names = Object.keys(headers).sort();
  const [path, query = ""] = request.target.split("?");
  const canonicalQuery = query.split("&").filter(Boolean).map((p) => (p.includes("=") ? p : `${p}=`)).sort().join("&");
  const canonical = [request.method, path, canonicalQuery, ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const key = [day, region, "s3", "aws4_request"].reduce<string | Buffer>(hmac, `AWS4${pair.secretAccessKey}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join("\n")).toString("hex");
  return {
    ...headers,
    ...options.unsigned,
    authorization: `AWS4-HMAC-SHA256 Credential=${pair.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}
