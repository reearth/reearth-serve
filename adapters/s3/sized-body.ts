import { createHash, type Hash } from "node:crypto";
import { ChecksumMismatchError } from "../../core/asset/integrity";

/**
 * A caller's stream that must contain exactly `size` bytes and, when a SHA-256
 * is declared, hash to it.
 *
 * The chunk that completes the size is held until the stream ends. A store
 * saves an object once it has every declared byte, so a body with bytes left
 * over, or with another hash, has to fail before that chunk is sent. A store
 * that ignores checksum headers then still keeps nothing (ADR-017 §2).
 */
export class SizedBody {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #size: number;
  readonly #expected: string | undefined;
  readonly #hash: Hash = createHash("sha256");
  #sha256: string | undefined;
  #taken = 0;
  #rest: Uint8Array | undefined;

  constructor(stream: ReadableStream<Uint8Array>, size: number, sha256?: string) {
    this.#reader = stream.getReader();
    this.#size = size;
    this.#expected = sha256?.toLowerCase();
  }

  /** The next `count` bytes. */
  async *take(count: number): AsyncGenerator<Uint8Array> {
    const end = this.#taken + count;
    if (this.#taken === this.#size) await this.#expectEnd();
    while (this.#taken < end) {
      const chunk = this.#rest ?? (await this.#read());
      if (!chunk) throw new Error(`body shorter than declared Content-Length ${this.#size} (got ${this.#taken})`);
      const part = chunk.subarray(0, end - this.#taken);
      this.#rest = part.byteLength < chunk.byteLength ? chunk.subarray(part.byteLength) : undefined;
      this.#taken += part.byteLength;
      this.#hash.update(part);
      if (this.#taken === this.#size) await this.#expectEnd();
      yield part;
    }
  }

  /** The SHA-256 of the body, once all of it was taken. */
  get sha256(): string {
    if (this.#sha256 === undefined) throw new Error("the body was not read to its end");
    return this.#sha256;
  }

  /** Tell the caller's stream that no more of it will be read. */
  cancel(): void {
    this.#reader.cancel().catch(() => {});
  }

  async #expectEnd(): Promise<void> {
    if (this.#rest ?? (await this.#read())) throw new Error(`body exceeds declared Content-Length ${this.#size}`);
    this.#sha256 ??= this.#hash.digest("hex");
    if (this.#expected !== undefined && this.#expected !== this.#sha256) {
      throw new ChecksumMismatchError(this.#expected, this.#sha256);
    }
  }

  async #read(): Promise<Uint8Array | undefined> {
    for (;;) {
      const { done, value } = await this.#reader.read();
      if (done) return undefined;
      if (value.byteLength > 0) return value;
    }
  }
}
