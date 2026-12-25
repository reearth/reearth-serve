import { randomBytes } from "node:crypto";
import { deflateRawSync, gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import { inflate, Undecodable, type InflateOptions } from "./inflate";

async function* pieces(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> {
  yield* parts;
}

async function decoded(input: AsyncGenerator<Uint8Array>, options: InflateOptions, upTo = Infinity): Promise<Buffer> {
  const out: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of inflate(input, options)) {
    out.push(chunk);
    if ((length += chunk.byteLength) >= upTo) break;
  }
  return Buffer.concat(out);
}

const raw = deflateRawSync(Buffer.from(Array.from({ length: 60_000 }, (_, i) => `<pos>${(i * 7919) % 100_003}</pos>`).join("\n")));

describe("inflate", () => {
  test("fails on damage, and on input that stops short of the end it promises", async () => {
    const damaged = Uint8Array.from(raw);
    damaged[0] = 0b111;
    await expect(decoded(pieces(damaged), { format: "deflate-raw", toEnd: true })).rejects.toThrow(Undecodable);
    await expect(decoded(pieces(raw.subarray(0, 5000)), { format: "deflate-raw", toEnd: true })).rejects.toThrow(Undecodable);
  });

  test("does not wait for ever when input cut at a block decodes to less than its caller wants", async () => {
    // One stored block, and no final one.
    const block = Buffer.from([0, 5, 0, 0xfa, 0xff, ...Buffer.from("hello")]);
    const read = decoded(pieces(block), { format: "deflate-raw", toEnd: false, stallMs: 40 }, 6);
    await expect(read).rejects.toThrow(/less than expected/);
  });

  test.each([
    [100_000, "gives what was decoded before it fails"],
    [1_000, "fails at once when nothing has left yet"],
  ])("with damage after %d bytes, %s", async (size) => {
    const data = randomBytes(size);
    const wrongEnd = gzipSync(data);
    wrongEnd[wrongEnd.byteLength - 1] ^= 1;
    const chunks: Uint8Array[] = [];
    const read = async () => {
      for await (const chunk of inflate(pieces(wrongEnd.subarray(0, -8), wrongEnd.subarray(-8)), { format: "gzip", toEnd: true })) chunks.push(chunk);
    };
    await expect(read()).rejects.toThrow(Undecodable);
    expect(Buffer.concat(chunks).equals(size > 64 * 1024 ? data : Buffer.alloc(0))).toBe(true);
  });

  test("gives all that input cut at a block decodes to without waiting for more", async () => {
    const block = Buffer.from([0, 5, 0, 0xfa, 0xff, ...Buffer.from("hello")]);
    const chunks = inflate(pieces(block, block), { format: "deflate-raw", toEnd: false, stallMs: 20_000 });
    let read = "";
    while (read.length < 10) read += Buffer.from((await chunks.next()).value!).toString();
    expect(read).toBe("hellohello");
    await chunks.return(undefined);
  }, 5_000);

  test("a failed read is reported as it is", async () => {
    const failing = async function* () {
      yield raw.subarray(0, 100);
      throw new Error("storage is down");
    };
    await expect(decoded(failing(), { format: "deflate-raw", toEnd: true })).rejects.toThrow("storage is down");
  });

  test("a caller that stops ends the input", async () => {
    let given = 0;
    let ended = false;
    const endless = async function* () {
      try {
        for (;;) {
          given++;
          yield Buffer.from([0, 0xff, 0xff, 0, 0, ...new Uint8Array(0xffff)]);
        }
      } finally {
        ended = true;
      }
    };
    await decoded(endless(), { format: "deflate-raw", toEnd: true }, 100_000);
    expect(ended).toBe(true);
    const atStop = given;
    await new Promise((r) => setTimeout(r, 20));
    expect(given).toBe(atStop);
    expect(given).toBeLessThan(20);
  });

  test("gives what is decoded while the input takes long to go on, and ends only after it", async () => {
    vi.stubGlobal("DecompressionStream", LateDecoder);
    try {
      let goOn = () => {};
      const stalling = async function* () {
        yield new Uint8Array(100);
        await new Promise<void>((resolve) => void (goOn = resolve));
      };
      const chunks = inflate(stalling(), { format: "gzip", toEnd: true });
      expect((await chunks.next()).value).toEqual(new Uint8Array(100));
      let ended = false;
      const end = chunks.return(undefined).then(() => void (ended = true));
      await new Promise((r) => setTimeout(r, 20));
      expect(ended).toBe(false);
      goOn();
      await end;
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("gathers the output of input at hand into large chunks, and holds back none for input that is not", async () => {
    const data = randomBytes(300_000);
    const compressed = deflateRawSync(data);
    const sizes = async (input: AsyncGenerator<Uint8Array>) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of inflate(input, { format: "deflate-raw", toEnd: true })) chunks.push(chunk);
      expect(Buffer.concat(chunks).equals(data)).toBe(true);
      return chunks.map((c) => c.byteLength);
    };
    const atHand = await sizes(pieces(compressed));
    expect(atHand.length).toBeLessThanOrEqual(300_000 / (64 * 1024) + 2);

    const slow = async function* () {
      for (let at = 0; at < compressed.byteLength; at += 20_000) {
        yield compressed.subarray(at, at + 20_000);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    expect(Math.max(...(await sizes(slow())))).toBeLessThan(64 * 1024);
  });

  test("gives the decoder no new piece while it still holds the last one", async () => {
    vi.stubGlobal("DecompressionStream", SlowToTakeDecoder);
    try {
      SlowToTakeDecoder.waiting = SlowToTakeDecoder.most = 0;
      const input = async function* () {
        for (;;) yield new Uint8Array(8 * 1024);
      };
      const chunks = inflate(input(), { format: "gzip", toEnd: true });
      for (let read = 0; read < 30; read++) await chunks.next();
      expect(SlowToTakeDecoder.most).toBe(1);
      await chunks.return(undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("feeds the decoder at the pace of its caller", async () => {
    vi.stubGlobal("DecompressionStream", EagerDecoder);
    try {
      let given = 0;
      const input = async function* () {
        for (;;) {
          given += 64 * 1024;
          yield new Uint8Array(64 * 1024);
        }
      };
      const chunks = inflate(input(), { format: "gzip", toEnd: true });
      EagerDecoder.fed = 0;
      await chunks.next();
      await new Promise((r) => setTimeout(r, 20));
      expect(EagerDecoder.fed).toBeLessThanOrEqual(8 * 1024);
      for (let read = 0; read < 10_000_000; ) read += (await chunks.next()).value!.byteLength;
      expect(EagerDecoder.fed).toBeLessThanOrEqual(16 * 1024);
      expect(given).toBe(64 * 1024);
      await chunks.return(undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test.each([
    ["the whole is read", async (chunks: AsyncGenerator<Uint8Array>) => { while (!(await chunks.next()).done); }],
    ["its caller leaves", async (chunks: AsyncGenerator<Uint8Array>) => { await chunks.next(); await chunks.return(undefined); }],
    ["the data is damaged", async (chunks: AsyncGenerator<Uint8Array>) => { await expect((async () => { while (!(await chunks.next()).done); })()).rejects.toThrow(Undecodable); }, 30],
  ])("leaves no timer running when %s", async (_, use, damagedAt = Infinity) => {
    vi.stubGlobal("DecompressionStream", class extends SoonDecoder { constructor() { super(damagedAt); } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const timers = vi.spyOn(globalThis, "setTimeout");
      let most = 0;
      const input = async function* () {
        for (let i = 0; i < 50; i++) {
          most = Math.max(most, vi.getTimerCount());
          yield new Uint8Array(8 * 1024);
        }
      };
      await use(inflate(input(), { format: "gzip", toEnd: true }));
      expect(timers).toHaveBeenCalled();
      expect(most).toBeLessThanOrEqual(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});

/** Gives back what is written to it soon after the write, before any timer fires. */
class SoonDecoder {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  constructor(damagedAt: number) {
    let output!: ReadableStreamDefaultController<Uint8Array>;
    let written = 0;
    this.readable = new ReadableStream({ start: (c) => void (output = c) });
    this.writable = new WritableStream({
      write(chunk) {
        const damaged = ++written > damagedAt;
        setImmediate(() => (damaged ? output.error(new TypeError("damaged")) : output.enqueue(chunk)));
      },
      close: () => output.close(),
    });
  }
}

/** Gives back what is written to it, some turns later. */
class LateDecoder extends TransformStream<Uint8Array, Uint8Array> {
  constructor() {
    super({ transform: (chunk, output) => void setTimeout(() => output.enqueue(chunk), 30) });
  }
}

/** Gives output for a piece before it has taken all of it. */
class SlowToTakeDecoder {
  static waiting = 0;
  static most = 0;
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  constructor() {
    let output!: ReadableStreamDefaultController<Uint8Array>;
    this.readable = new ReadableStream({ start: (c) => void (output = c) });
    const taking = new WritableStream<Uint8Array>({
      async write() {
        output.enqueue(new Uint8Array(64 * 1024));
        await new Promise((r) => setTimeout(r, 3));
        SlowToTakeDecoder.waiting--;
      },
    });
    const writer = taking.getWriter();
    const write = (chunk: Uint8Array) => {
      SlowToTakeDecoder.most = Math.max(SlowToTakeDecoder.most, ++SlowToTakeDecoder.waiting);
      return writer.write(chunk);
    };
    const abort = () => writer.abort();
    this.writable = { getWriter: () => ({ closed: writer.closed, write, abort }) } as unknown as WritableStream<Uint8Array>;
  }
}

/** Its writes resolve at once. Each byte becomes 1000, read 4096 at a time. */
class EagerDecoder {
  static fed = 0;
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  constructor() {
    let output!: ReadableStreamDefaultController<Uint8Array>;
    this.readable = new ReadableStream({ start: (c) => void (output = c) });
    this.writable = new WritableStream({
      write(chunk) {
        EagerDecoder.fed += chunk.byteLength;
        setTimeout(() => {
          for (let left = chunk.byteLength * 1000; left > 0; left -= 4096) output.enqueue(new Uint8Array(Math.min(left, 4096)));
        });
      },
    });
  }
}
