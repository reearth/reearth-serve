#!/usr/bin/env tsx
// Ask a real bucket whether it enforces the SHA-256 and the `If-None-Match: *`
// signed into a presigned upload URL (ADR-017 §2, Open issues). It writes and removes a few
// 32-byte objects under `checksum-check/`, and nothing else.
//
//   CHECK_S3_ENDPOINT, CHECK_S3_BUCKET, CHECK_S3_ACCESS_KEY_ID and
//   CHECK_S3_SECRET_ACCESS_KEY in the environment, then
//   npx tsx scripts/check-presigned-checksum.ts
//
// Exit code: 0 enforced and kept, 1 not, 2 could not be told.
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { AwsClient } from "aws4fetch";
import { R2PresignedUrlGenerator } from "../adapters/cloudflare/presigned";

export interface Bucket {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface Finding {
  question: string;
  holds: boolean;
  detail: string;
}

/** A failure whose text is ours. Any other one may quote a key, a signature or the endpoint. */
class CheckError extends Error {}

const TYPE = "application/octet-stream";
const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const base64 = (body: Uint8Array) => createHash("sha256").update(body).digest("base64");

/** Throws when the bucket refuses a correct upload, which leaves the questions open. */
export async function checkPresignedChecksum(target: Bucket, send: typeof fetch = fetch): Promise<Finding[]> {
  const urls = new R2PresignedUrlGenerator(target);
  const signer = new AwsClient({ ...target, service: "s3", region: "auto" });
  const right = new TextEncoder().encode(randomUUID().replaceAll("-", ""));
  const wrong = new TextEncoder().encode(randomUUID().replaceAll("-", ""));
  const written: string[] = [];

  const signed = async (method: "HEAD" | "DELETE", key: string) => send(await signer.sign(
    new URL(`/${target.bucket}/${key}`, target.endpoint),
    { method, ...(method === "HEAD" && { headers: { "x-amz-checksum-mode": "ENABLED" } }) },
  ));
  /** A temporary failure says nothing about what the store enforces. */
  const statusOf = async (answer: Response) => {
    await answer.body?.cancel();
    if ([429, 500, 502, 503, 504].includes(answer.status)) throw new CheckError(`the store answered ${answer.status}, which can be temporary; run the check again`);
    return answer.status;
  };
  const upload = async (body: Uint8Array<ArrayBuffer>, change: (headers: Record<string, string>) => void = () => {}) => {
    const key = `checksum-check/${randomUUID()}`;
    written.push(key);
    const put = await urls.generatePutUrl(key, TYPE, 300, { sha256: createHash("sha256").update(right).digest("hex") });
    const headers = { "Content-Type": TYPE, ...put.headers };
    change(headers);
    const status = await statusOf(await send(put.url, { method: "PUT", headers, body }));
    const head = await signed("HEAD", key);
    const found = await statusOf(head);
    if (!head.ok && found !== 404) throw new CheckError(`HEAD answered ${found}; the key needs read access`);
    return { status, stored: head.ok, checksum: head.headers.get("x-amz-checksum-sha256") };
  };
  /** The same bytes, so that only the condition can refuse the second write. */
  const uploadTwice = async () => {
    const key = `checksum-check/${randomUUID()}`;
    written.push(key);
    const put = await urls.generatePutUrl(key, TYPE, 300, { sha256: createHash("sha256").update(right).digest("hex"), createOnly: true });
    const write = async () => statusOf(await send(put.url, { method: "PUT", headers: { "Content-Type": TYPE, ...put.headers }, body: right }));
    const first = await write();
    return { first, second: await write() };
  };
  const refused = (question: string, { status, stored }: { status: number; stored: boolean }): Finding => ({
    question, holds: status >= 400 && status < 500 && !stored, detail: `answered ${status}, ${stored ? "object stored" : "nothing stored"}`,
  });

  try {
    const good = await upload(right);
    if (good.status !== 200 || !good.stored) {
      throw new CheckError(`a correct upload was answered with ${good.status}; check the endpoint, the bucket and the key's permissions`);
    }
    const { first, second } = await uploadTwice();
    return [
      {
        question: "The store keeps the hash of a correct upload and reports it",
        holds: good.checksum === base64(right), detail: !good.checksum ? "no hash reported" : SHA256_BASE64.test(good.checksum) ? `reported ${good.checksum}` : "reported something that is no SHA-256",
      },
      refused("Other bytes than the declared ones are refused", await upload(wrong)),
      refused("The upload is refused without the checksum header", await upload(right, (h) => { delete h["x-amz-checksum-sha256"]; })),
      refused("The upload is refused with another checksum than the signed one", await upload(wrong, (h) => { h["x-amz-checksum-sha256"] = base64(wrong); })),
      { question: "A first write signed for If-None-Match is accepted (on a store that refuses it, Serve takes no single presigned uploads)", holds: first === 200, detail: `answered ${first}` },
      { question: "A second write to the same URL is refused with 412", holds: first === 200 && second === 412, detail: `answered ${second}` },
    ];
  } finally {
    for (const key of written) {
      const answer = await signed("DELETE", key).catch(() => null);
      if (!answer?.ok && answer?.status !== 404) console.error(`could not delete ${key}; remove it by hand`);
    }
  }
}

export function fromEnvironment(env: NodeJS.ProcessEnv): Bucket {
  const read = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new CheckError(`${name} is not set`);
    if (!/^[\x21-\x7e]+$/.test(value)) throw new CheckError(`${name} has a space, a line break or another character that does not belong there`);
    return value;
  };
  const endpoint = read("CHECK_S3_ENDPOINT");
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CheckError("CHECK_S3_ENDPOINT must be an http or https URL without credentials or a query");
  }
  return {
    endpoint, bucket: read("CHECK_S3_BUCKET"),
    accessKeyId: read("CHECK_S3_ACCESS_KEY_ID"), secretAccessKey: read("CHECK_S3_SECRET_ACCESS_KEY"),
  };
}

/** What to print for a failure. Text that is not ours is left out. */
export function describeFailure(e: unknown): string {
  if (e instanceof CheckError) return e.message;
  const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  return `the request failed${typeof code === "string" && /^[A-Z_0-9]{1,40}$/.test(code) ? ` (${code})` : ""}; check the endpoint and the network`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const findings = await checkPresignedChecksum(fromEnvironment(process.env));
    for (const { question, holds, detail } of findings) console.log(`${holds ? "yes" : "NO "}  ${question} (${detail})`);
    process.exitCode = findings.every(({ holds }) => holds) ? 0 : 1;
  } catch (e) {
    console.error(`The check could not finish: ${describeFailure(e)}`);
    process.exitCode = 2;
  }
}
