import { AwsV4Signer } from "aws4fetch";
import { parseMediaType } from "../file/media-type";
import { withLength } from "../file/stream";
import { isContentEncoding } from "./attributes";
import { fromBase64 } from "./hash";
import { encodePath } from "./s3/uri";
import type { ByteSpan, Upstream, UpstreamFailure, UpstreamObject, UpstreamProfile, UpstreamResult, Upstreams } from "./upstream";

/**
 * One request as this runtime sends it: no redirect is followed and the body
 * comes as stored, never decoded. `fetch` cannot promise the second on every
 * runtime, so the composition root brings its own.
 */
export type RawFetch = (url: string, init: { method: "GET" | "HEAD"; headers: Headers; signal: AbortSignal }) => Promise<Response>;

export type UpstreamTimeouts = {
  /** Until the response's headers are in. */
  answerMs: number;
  /** Between two pieces of a body. */
  idleMs: number;
};

export const UPSTREAM_TIMEOUTS: UpstreamTimeouts = { answerMs: 15_000, idleMs: 30_000 };

const MAX_META_BYTES = 8 * 1024;
const META_PREFIXES = ["x-amz-meta-", "x-goog-meta-"];
const MAX_KEY_BYTES = 1024;

const failure = (reason: UpstreamFailure, status?: number): { ok: false; reason: UpstreamFailure; status?: number } =>
  ({ ok: false, reason, ...(status !== undefined && { status }) });

/**
 * The one URL of `key`. Null for a key that a URL cannot name as it is: `.`
 * and `..` segments are resolved by every URL parser, so such a key could
 * reach another object, or another bucket.
 */
export function objectUrl({ origin, bucket }: Pick<UpstreamProfile, "origin" | "bucket">, key: string): string | null {
  if (key === "" || /[\0\p{Cs}]/u.test(key) || new TextEncoder().encode(key).length > MAX_KEY_BYTES) return null;
  if (key.split("/").some((segment) => segment === "." || segment === "..")) return null;
  const url = `${origin}/${bucket}/${encodePath(key)}`;
  return new URL(url).href === url ? url : null;
}

export function upstreamClient(profile: UpstreamProfile, fetchRaw: RawFetch, timeouts: UpstreamTimeouts = UPSTREAM_TIMEOUTS): Upstream {
  const signingKeys = new Map<string, ArrayBuffer>();

  async function send(method: "GET" | "HEAD", url: string, conditions: Record<string, string>): Promise<UpstreamResult<{ res: Response; abort: AbortController }>> {
    const signed = await new AwsV4Signer({
      method, url, headers: { ...conditions, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
      accessKeyId: profile.accessKeyId, secretAccessKey: profile.secretAccessKey, service: "s3", region: profile.region, cache: signingKeys,
    }).sign();
    // Unsigned, since a proxy may change it. With it, GCS sends an object stored as gzip the way it is stored.
    signed.headers.set("Accept-Encoding", "gzip");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeouts.answerMs);
    let res: Response;
    try {
      res = await fetchRaw(url, { method, headers: signed.headers, signal: abort.signal });
    } catch {
      return failure(abort.signal.aborted ? "timeout" : "network");
    } finally {
      clearTimeout(timer);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      abort.abort();
      return failure("redirected");
    }
    return { ok: true, value: { res, abort } };
  }

  return {
    name: profile.name,

    async head(key) {
      const url = objectUrl(profile, key);
      if (!url) return { ok: true, value: null };
      const sent = await send("HEAD", url, {});
      if (!sent.ok) return sent;
      const { res, abort } = sent.value;
      abort.abort();
      if (res.status === 404) return { ok: true, value: null };
      if (res.status === 401 || res.status === 403) return failure("refused", res.status);
      if (res.status !== 200) return failure("status", res.status);
      const object = describedBy(res.headers);
      return object ? { ok: true, value: object } : failure("malformed");
    },

    async read(key, object, span) {
      const url = objectUrl(profile, key);
      if (!url) return failure("malformed");
      const length = span?.length ?? object.size;
      if (length === 0) return { ok: true, value: new Blob([]).stream() };
      const sent = await send("GET", url, {
        "If-Match": object.etag,
        ...(span && { Range: `bytes=${span.offset}-${span.offset + span.length - 1}` }),
      });
      if (!sent.ok) return sent;
      const { res, abort } = sent.value;
      const refuse = (reason: UpstreamFailure, status?: number) => {
        abort.abort();
        return failure(reason, status);
      };
      if (res.status === 404 || res.status === 412) return refuse("changed", res.status);
      if (res.status !== (span ? 206 : 200)) return refuse("status", res.status);
      if (res.headers.get("ETag") !== object.etag) return refuse("changed");
      const declared = lengthOf(res.headers);
      if (declared !== null && declared !== length) return refuse("malformed");
      if (span && res.headers.get("Content-Range") !== `bytes ${span.offset}-${span.offset + span.length - 1}/${object.size}`) return refuse("malformed");
      if (!res.body) return refuse("malformed");
      return { ok: true, value: withLength(unlessIdle(res.body, abort, timeouts.idleMs), length) };
    },
  };
}

export function upstreamsOf(
  profiles: ReadonlyMap<string, UpstreamProfile>, fetchRaw: RawFetch, maxImportBytes: number, timeouts?: UpstreamTimeouts,
): Upstreams {
  const clients = new Map([...profiles].map(([name, profile]) => [name, { projectId: profile.projectId, client: upstreamClient(profile, fetchRaw, timeouts) }]));
  return {
    maxImportBytes,
    find(name, projectId) {
      const found = clients.get(name);
      return found?.projectId === projectId ? found.client : null;
    },
  };
}

function unlessIdle(body: ReadableStream<Uint8Array>, abort: AbortController, idleMs: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error("the upstream stopped sending"));
        }, idleMs);
      });
      try {
        const { done, value } = await Promise.race([reader.read(), idle]);
        if (done) controller.close();
        else controller.enqueue(value);
      } finally {
        clearTimeout(timer);
      }
    },
    async cancel() {
      abort.abort();
      await reader.cancel().catch(() => undefined);
    },
  }, { highWaterMark: 0 });
}

function lengthOf(headers: Headers): number | null {
  const raw = headers.get("Content-Length") ?? "";
  const length = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(length) ? length : null;
}

/** What Serve takes from the headers. Nothing else an upstream sends goes any further. */
function describedBy(headers: Headers): UpstreamObject | null {
  const stored = headers.get("x-goog-stored-content-length");
  const size = lengthOf(stored === null ? headers : new Headers({ "Content-Length": stored }));
  const etag = headers.get("ETag");
  const modified = new Date(headers.get("Last-Modified") ?? NaN);
  if (size === null || !etag || !/^"[\x21\x23-\x7e]{1,256}"$/.test(etag) || Number.isNaN(modified.getTime()) || modified.getTime() < 0) return null;
  const userMeta = userMetaOf(headers);
  const encoding = headers.get("x-goog-stored-content-encoding") ?? headers.get("Content-Encoding");
  const contentEncoding = encoding === null || encoding === "" || encoding === "identity" ? null : encoding;
  if (!userMeta || (contentEncoding !== null && !isContentEncoding(contentEncoding))) return null;
  const contentType = headers.get("Content-Type") ?? "";
  return {
    size, etag, modified, contentEncoding, userMeta,
    contentType: contentType.length <= 255 && parseMediaType(contentType) ? contentType : "application/octet-stream",
    ...hashesOf(headers, etag),
  };
}

function userMetaOf(headers: Headers): Record<string, string> | null {
  const meta: Record<string, string> = {};
  let bytes = 0;
  for (const [name, value] of headers) {
    const prefix = META_PREFIXES.find((p) => name.startsWith(p));
    if (!prefix || name.length === prefix.length) continue;
    bytes += name.length + value.length;
    meta[name.slice(prefix.length)] = value;
  }
  return bytes <= MAX_META_BYTES ? meta : null;
}

function bytesOf(base64: string, length: number): Uint8Array | null {
  try {
    const bytes = fromBase64(base64);
    return bytes.length === length ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * `x-goog-hash` when there is one. An S3 ETag is the MD5 only of an object
 * put in one part and not encrypted under a KMS or customer key.
 */
function hashesOf(headers: Headers, etag: string): Pick<UpstreamObject, "md5" | "crc32c"> {
  const declared = new Map((headers.get("x-goog-hash") ?? "").split(",").map((part) => {
    const text = part.trim();
    const eq = text.indexOf("=");
    return [text.slice(0, eq), text.slice(eq + 1)] as const;
  }));
  const crc = bytesOf(declared.get("crc32c") ?? "", 4);
  const crc32c = crc && new DataView(crc.buffer, crc.byteOffset, 4).getUint32(0);
  const md5 = bytesOf(declared.get("md5") ?? "", 16);
  if (md5 || headers.has("x-goog-hash")) return { md5, crc32c };
  const encryption = headers.get("x-amz-server-side-encryption");
  const plain = (encryption === null || encryption === "AES256") && !headers.has("x-amz-server-side-encryption-customer-algorithm");
  const hex = plain ? /^"([0-9a-f]{32})"$/.exec(etag)?.[1] : undefined;
  return { md5: hex ? Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16)) : null, crc32c };
}
