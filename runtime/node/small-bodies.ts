import { MAX_BODY_BYTES } from "../../core/body-limit";

/** What all bodies together may hold while they arrive. */
const MAX_ARRIVING_BYTES = 128 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

type Refusal = { code: "body_incomplete" | "body_too_large" | "body_timeout" | "server_busy"; refusal: string };
export type SmallBodyLimits = { maxBytes?: number; maxArrivingBytes?: number; timeoutMs?: number };

/**
 * Reads bodies that are not files into memory, before anybody knows who sends
 * them. One process serves everyone, so neither one body nor many slow ones may
 * fill it.
 */
export class SmallBodies {
  readonly #limits: Required<SmallBodyLimits>;
  #arriving = 0;

  constructor({ maxBytes = MAX_BODY_BYTES, maxArrivingBytes = MAX_ARRIVING_BYTES, timeoutMs = TIMEOUT_MS }: SmallBodyLimits = {}) {
    this.#limits = { maxBytes, maxArrivingBytes, timeoutMs };
  }

  async read(request: Request): Promise<{ request: Request } | Refusal> {
    if (!request.body) return { request };
    const { maxBytes, maxArrivingBytes, timeoutMs } = this.#limits;
    const tooLarge: Refusal = { code: "body_too_large", refusal: `The request body is larger than ${maxBytes} bytes` };
    if (Number(request.headers.get("Content-Length")) > maxBytes) return tooLarge;

    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      void reader.cancel().catch(() => {});
    }, timeoutMs);
    const refuse = (refusal: Refusal) => {
      void reader.cancel().catch(() => {});
      return refusal;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (late) return { code: "body_timeout", refusal: "The request body took too long to arrive" };
        if (done) break;
        length += value.byteLength;
        this.#arriving += value.byteLength;
        if (length > maxBytes) return refuse(tooLarge);
        if (this.#arriving > maxArrivingBytes) return refuse({ code: "server_busy", refusal: "Too many requests are arriving at once" });
        chunks.push(value);
      }
    } catch {
      return { code: "body_incomplete", refusal: "The request body ended early" };
    } finally {
      clearTimeout(timer);
      this.#arriving -= length;
    }
    const { url, method, headers, signal } = request;
    return { request: new Request(url, { method, headers, signal, body: new Uint8Array(Buffer.concat(chunks)) }) };
  }
}
