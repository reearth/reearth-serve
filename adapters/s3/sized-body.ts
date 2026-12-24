/**
 * A caller's stream that must contain exactly `size` bytes.
 *
 * The chunk that completes the size is held until the stream ends. A store
 * saves an object once it has every declared byte, so a body with bytes left
 * over has to fail before that chunk is sent.
 */
export class SizedBody {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #size: number;
  #taken = 0;
  #rest: Uint8Array | undefined;

  constructor(stream: ReadableStream<Uint8Array>, size: number) {
    this.#reader = stream.getReader();
    this.#size = size;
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
      if (this.#taken === this.#size) await this.#expectEnd();
      yield part;
    }
  }

  /** Tell the caller's stream that no more of it will be read. */
  cancel(): void {
    this.#reader.cancel().catch(() => {});
  }

  async #expectEnd(): Promise<void> {
    if (this.#rest ?? (await this.#read())) throw new Error(`body exceeds declared Content-Length ${this.#size}`);
  }

  async #read(): Promise<Uint8Array | undefined> {
    for (;;) {
      const { done, value } = await this.#reader.read();
      if (done) return undefined;
      if (value.byteLength > 0) return value;
    }
  }
}
