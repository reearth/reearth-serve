import http from "node:http";
import https from "node:https";
import { gunzipSync } from "node:zlib";
import { S3Error } from "./error";

export type Timeouts = {
  /** Until the connection, TLS included, is ready. */
  connectMs: number;
  /**
   * For the store to start its answer to a GET or HEAD of an object. Shorter
   * than `responseMs`, because a store that never answers holds a connection
   * for this long even after the client that asked has left.
   */
  readMs: number;
  /**
   * For the store to act otherwise: accept a piece of an upload, answer a
   * write or a listing, or send more of a response that is being read.
   */
  responseMs: number;
  /** For the reader of an object's body to ask for more before its connection is given up. */
  idleMs: number;
};

export type RequestBody = Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

export type OutgoingRequest = {
  operation: string;
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: RequestBody;
  /** For the store to start its answer. */
  answerMs: number;
};

const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_DISCARDED_BYTES = 64 * 1024;

export type Exchange = { response: http.IncomingMessage; abort(): void };

/**
 * HTTP over `node:http`, because `fetch` decodes a stored `Content-Encoding`,
 * sends streams chunked, which S3 refuses, and follows redirects.
 */
export class Transport {
  // Reused connections can turn out to be closed. A request without a body is
  // simply sent again; an upload cannot be, so it opens its own connection.
  readonly #agents = { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true }) };
  readonly #timeouts: Timeouts;

  constructor(timeouts: Timeouts) {
    this.#timeouts = timeouts;
  }

  /** Rejects with an `S3Error`, or with whatever a streamed body threw. */
  async exchange(outgoing: OutgoingRequest): Promise<Exchange> {
    const { operation, method, url, headers, body, answerMs } = outgoing;
    const secure = url.protocol === "https:";
    const request = (secure ? https : http).request(url, {
      method,
      headers,
      agent: body === undefined && this.#agents[secure ? "https" : "http"],
    });
    const answered = this.#response(request, { operation, secure, answerMs });
    const abort = () => void request.destroy();

    if (body === undefined) {
      request.end();
      return { response: await answered, abort };
    }

    const sent = sendBody(request, body, { operation, timeoutMs: this.#timeouts.responseMs });
    sent.catch(() => {});
    answered.catch(() => {});
    try {
      const response = await Promise.race([answered, sent.then(() => answered)]);
      if (isSuccess(response)) {
        // Only a body that was sent to its end has the declared length.
        await sent;
        if (!request.writableEnded) throw new S3Error({ operation, status: null, code: "BodyNotRead" });
      }
      return { response, abort };
    } catch (e) {
      abort();
      throw e;
    }
  }

  #response(
    request: http.ClientRequest,
    { operation, secure, answerMs }: { operation: string; secure: boolean; answerMs: number },
  ): Promise<http.IncomingMessage> {
    const { connectMs } = this.#timeouts;
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let settled = false;
      const settle = () => {
        settled = true;
        clearTimeout(timer);
      };
      const limit = (ms: number, code: string) => {
        if (settled) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          settle();
          reject(new S3Error({ operation, status: null, code }));
          request.destroy();
        }, ms);
      };
      let ended = false;
      request.on("socket", (socket) => {
        if (!socket.connecting) return;
        limit(connectMs, "ConnectTimeout");
        socket.once(secure ? "secureConnect" : "connect", () => {
          if (!ended) clearTimeout(timer);
        });
      });
      request.on("finish", () => {
        ended = true;
        limit(answerMs, "ResponseTimeout");
      });
      request.on("response", (response) => {
        settle();
        // Destroying a response makes it emit an error; its reader reports it.
        response.on("error", () => {});
        resolve(response);
      });
      request.on("error", (e) => {
        settle();
        reject(new S3Error({ operation, status: null, code: systemCode(e) }));
      });
    });
  }

  /** Let a response end by itself so its connection can be used again, unless it is long or slow. */
  discard(response: http.IncomingMessage): void {
    const timer = setTimeout(() => response.destroy(), this.#timeouts.responseMs);
    let size = 0;
    response.on("data", (chunk: Uint8Array) => {
      size += chunk.byteLength;
      if (size > MAX_DISCARDED_BYTES) response.destroy();
    });
    response.on("close", () => clearTimeout(timer));
  }

  /** Read a whole response, failing rather than holding more than `maxBytes` or waiting over `pieceMs` for more. */
  async readText(
    response: http.IncomingMessage,
    operation: string,
    maxBytes: number,
    pieceMs = this.#timeouts.responseMs,
  ): Promise<string> {
    const status = response.statusCode ?? null;
    let stalled = false;
    const timer = setTimeout(() => {
      stalled = true;
      response.destroy();
    }, pieceMs);
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response) {
        timer.refresh();
        size += chunk.byteLength;
        if (size > maxBytes) break;
        chunks.push(chunk);
      }
    } catch (e) {
      throw new S3Error({ operation, status, code: stalled ? "ResponseTimeout" : systemCode(e) });
    } finally {
      clearTimeout(timer);
    }
    if (size > maxBytes) throw new S3Error({ operation, status, code: "ResponseTooLarge" });
    const bytes = Buffer.concat(chunks);
    if (response.headers["content-encoding"] !== "gzip") return bytes.toString("utf8");
    return gunzipSync(bytes, { maxOutputLength: maxBytes }).toString("utf8");
  }
}

export function isSuccess(response: http.IncomingMessage): boolean {
  const status = response.statusCode ?? 0;
  return status >= 200 && status < 300;
}

/**
 * Each piece must be accepted within `timeoutMs`. Waiting for the caller's
 * chunks is not limited, because its client may be slow.
 */
async function sendBody(
  request: http.ClientRequest,
  chunks: RequestBody,
  { operation, timeoutMs }: { operation: string; timeoutMs: number },
): Promise<void> {
  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.byteLength; start += MAX_WRITE_BYTES) {
      if (request.destroyed) return;
      const accepted = await write(request, chunk.subarray(start, start + MAX_WRITE_BYTES), timeoutMs);
      if (!accepted) throw new S3Error({ operation, status: null, code: "ResponseTimeout" });
    }
  }
  if (!request.destroyed) request.end();
}

/** False when the connection has not taken `piece` in time. */
function write(request: http.ClientRequest, piece: Uint8Array, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (accepted: boolean) => {
      clearTimeout(timer);
      request.off("close", closed);
      resolve(accepted);
    };
    const closed = () => settle(true);
    const timer = setTimeout(() => settle(false), timeoutMs);
    request.on("close", closed);
    request.write(piece, closed);
  });
}

export function systemCode(e: unknown): string | undefined {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined;
}
