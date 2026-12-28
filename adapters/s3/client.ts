import { setTimeout as sleep } from "node:timers/promises";
import type { IncomingMessage } from "node:http";
import { AwsV4Signer } from "aws4fetch";
import type { CredentialSource, S3ClientConfig, S3Location } from "./config";
import { S3Error } from "./error";
import { isSuccess, Transport, type RequestBody, type Timeouts } from "./transport";
import { completionErrorCode, errorCode } from "./xml";

const MAX_KEY_BYTES = 1024;
const LONE_SURROGATE = /\p{Surrogate}/u;
const MAX_ERROR_BYTES = 64 * 1024;
/** SigV4 refuses a longer life. */
const MAX_PRESIGN_SECONDS = 604_800;

declare const objectPathBrand: unique symbol;
/** The encoded path of one object, which can name neither the bucket nor another object. */
export type ObjectPath = string & { readonly [objectPathBrand]: true };

/** Null when no object can be stored under `key`. */
export function objectPath(key: string): ObjectPath | null {
  // URL parsing resolves dot segments, so `a/../b` would address `b`.
  const segments = key.split("/");
  const unsafe = key === "" || key.includes("\0") || segments.some((s) => s === "." || s === "..");
  if (unsafe || LONE_SURROGATE.test(key) || Buffer.byteLength(key) > MAX_KEY_BYTES) return null;
  return segments.map(encode).join("/") as ObjectPath;
}

export function requireObjectPath(key: string): ObjectPath {
  const path = objectPath(key);
  if (path === null) throw new Error("the object key cannot be stored");
  return path;
}

/** RFC 3986 encoding, the form the signature is computed over. */
export function encode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

type Target = {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  path: ObjectPath | "bucket";
  query?: Record<string, string>;
  headers?: Record<string, string>;
};

export type S3Request = Target & { operation: string; body?: RequestBody };

export type S3ClientOptions = Partial<Timeouts> & {
  /** Waits before each retry of a request without a body. */
  retryDelaysMs?: readonly number[];
  now?: () => Date;
};

/** Signs and sends requests to one bucket. */
export class S3Client {
  readonly timeouts: Timeouts;
  readonly #location: S3Location;
  readonly #credentials: CredentialSource;
  readonly #transport: Transport;
  readonly #retryDelaysMs: readonly number[];
  readonly #now: () => Date;
  /** Kept by the signer. Its keys contain the secret, so it must never leave this field. */
  readonly #signingKeys = new Map<string, ArrayBuffer>();

  constructor(config: S3ClientConfig, options: S3ClientOptions = {}) {
    this.#location = config;
    this.#credentials = "credentials" in config ? config.credentials : async () => config;
    this.timeouts = {
      connectMs: options.connectMs ?? 10_000,
      readMs: options.readMs ?? 30_000,
      responseMs: options.responseMs ?? 120_000,
      idleMs: options.idleMs ?? 5_000,
    };
    this.#transport = new Transport(this.timeouts);
    this.#retryDelaysMs = options.retryDelaysMs ?? [200, 800];
    this.#now = options.now ?? (() => new Date());
  }

  /** The caller must consume or destroy the returned response. */
  async send(request: S3Request): Promise<IncomingMessage> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#attempt(request);
      } catch (e) {
        const delay = request.body === undefined ? this.#retryDelaysMs[attempt] : undefined;
        if (delay === undefined || !(e instanceof S3Error && e.isTransient)) throw e;
        await sleep(delay);
      }
    }
  }

  async sendForText(request: S3Request, maxBytes: number): Promise<string> {
    return this.#transport.readText(await this.send(request), request.operation, maxBytes);
  }

  /** For a request whose success response says nothing in its body. */
  async sendForHeaders(request: S3Request): Promise<IncomingMessage> {
    const response = await this.send(request);
    this.#transport.discard(response);
    return response;
  }

  /** A URL that performs `target` until it expires. Its headers must be sent exactly as given. */
  async presign(target: Target & { expiresInSeconds: number }): Promise<string> {
    const { expiresInSeconds } = target;
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > MAX_PRESIGN_SECONDS) {
      throw new RangeError(`a presigned URL must expire after 1 to ${MAX_PRESIGN_SECONDS} whole seconds`);
    }
    const query = { ...target.query, "X-Amz-Expires": String(expiresInSeconds) };
    const signer = await this.#signer({ ...target, query }, this.#location.publicEndpoint, true);
    const { url } = await signer.sign();
    // The signer rewrites the query as a form, where a space becomes `+`.
    return url.href.replace(/\+/g, "%20");
  }

  async #attempt(request: S3Request): Promise<IncomingMessage> {
    const { operation, body } = request;
    const readsObject = (request.method === "GET" || request.method === "HEAD") && request.path !== "bucket";
    const answerMs = readsObject ? this.timeouts.readMs : this.timeouts.responseMs;
    const signer = await this.#signer(request, this.#location.endpoint, false);
    const { method, url, headers } = await signer.sign();
    const { response, abort } = await this.#transport.exchange({
      operation,
      method,
      url,
      // Cloud Storage unpacks a file stored with gzip for a client that does not ask
      // for it, and then says neither its encoding nor its length. Not signed,
      // because Google's front end changes this header.
      headers: { ...Object.fromEntries(headers), ...(readsObject && { "Accept-Encoding": "gzip" }) },
      body,
      answerMs,
    });
    if (isSuccess(response)) return response;

    const text = await this.#transport.readText(response, operation, MAX_ERROR_BYTES, answerMs).catch(() => "");
    // The rest of a refused upload is never sent, so its connection is useless.
    if (body !== undefined) abort();
    // A HEAD response has no body to name the reason.
    const code = method === "HEAD" && response.statusCode === 404 ? "NotFound"
      : operation === "CompleteMultipartUpload" ? completionErrorCode(text) : errorCode(text);
    throw new S3Error({ operation, status: response.statusCode ?? null, code });
  }

  async #signer(target: Target, endpoint: string, signQuery: boolean): Promise<AwsV4Signer> {
    const { accessKeyId, secretAccessKey, sessionToken } = await this.#credentials();
    return new AwsV4Signer({
      method: target.method,
      url: this.#url(endpoint, target),
      headers: target.headers,
      accessKeyId,
      secretAccessKey: secretAccessKey.reveal(),
      sessionToken: sessionToken?.reveal(),
      service: "s3",
      region: this.#location.region,
      cache: this.#signingKeys,
      datetime: this.#now().toISOString().replace(/[:-]|\.\d{3}/g, ""),
      signQuery,
      // Content-Type is otherwise left out, and an uploader could change it.
      allHeaders: true,
    });
  }

  #url(endpoint: string, { path, query = {} }: Target): string {
    const { bucket, pathStyle } = this.#location;
    const base = pathStyle ? `${endpoint}/${bucket}` : endpoint.replace("://", `://${bucket}.`);
    const search = Object.entries(query).map(([name, value]) => `${encode(name)}=${encode(value)}`);
    return `${base}${path === "bucket" ? "" : `/${path}`}${search.length > 0 ? `?${search.join("&")}` : ""}`;
  }
}
