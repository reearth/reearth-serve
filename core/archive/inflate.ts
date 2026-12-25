const STALL_MS = 5_000;

/** The compressed data does not decode, as opposed to a read that failed. */
export class Undecodable extends Error {}

export interface InflateOptions {
  format: "deflate-raw" | "gzip";
  /** Whether the input runs to the end of the compressed stream, or stops at a block boundary inside it. */
  toEnd: boolean;
  stallMs?: number;
}

/**
 * Decodes `input` with the platform's decoder at the pace of its caller. A
 * write to the decoder does not say how much output waits to be read, so input
 * goes in piece by piece, and only while a read finds nothing decoded already.
 * The output of several pieces leaves as one chunk while input is at hand.
 *
 * What was decoded before a failure is given first, unless nothing has left
 * yet: the caller can then still answer with an error.
 *
 * Input that takes up far more than what it decodes to is refused.
 */
export async function* inflate(input: AsyncGenerator<Uint8Array>, { format, toEnd, stallMs = STALL_MS }: InflateOptions): AsyncGenerator<Uint8Array> {
  const decoder = new DecompressionStream(format);
  const reader = decoder.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const writer = decoder.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
  writer.closed.catch(() => {});
  const pieces = cutTo(input, FEED_BYTES);
  let next: Promise<IteratorResult<Uint8Array, void>> | null = null;
  let arrived = false;
  let fed = false;
  let failed = false;
  let begun = false;
  let written = Promise.resolve();
  let taken = 0;
  let decoded = 0;
  let ready: Uint8Array[] = [];
  let readyBytes = 0;
  const gathered = () => {
    const chunk = ready.length === 1 ? ready[0] : joined(ready, readyBytes);
    ready = [];
    readyBytes = 0;
    begun = true;
    return chunk;
  };
  try {
    for (;;) {
      const read = pendingRead(reader);
      await microtasks(() => read.settled);
      while (!read.settled && !fed) {
        // Output may come before the decoder has taken all of the last piece.
        await Promise.race([written, read.settling]);
        if (read.settled) break;
        if (!next) {
          arrived = false;
          next = pieces.next();
          const arrive = () => void (arrived = true);
          next.then(arrive, arrive);
        }
        if (readyBytes > 0) {
          await microtasks(() => arrived || read.settled);
          if (!arrived && !read.settled) yield gathered();
        }
        // The decoder may answer late, and the input may take long to go on.
        const piece = await Promise.race([next, read.settling]);
        if (!piece) break;
        next = null;
        if (piece.done) {
          fed = true;
          if (toEnd) writer.close().catch(() => {});
          break;
        }
        if (taken > 2 * decoded + MAX_WASTE) throw new Undecodable("the data decodes to far less than it takes up");
        taken += piece.value.byteLength;
        // The decoder reports what it refuses on its readable side.
        written = writer.write(piece.value).catch(() => {});
        await Promise.race([written, read.settling]);
        if (!read.settled) await nextTurnOr(read.settling);
      }
      // Input that stops between blocks leaves the decoder waiting for more, with
      // no sign of it when it decodes to less than the caller expects.
      if (fed && !toEnd && !read.settled && readyBytes > 0) yield gathered();
      const { done, value } = await (fed && !toEnd ? within(stallMs, read.result) : read.result);
      if (done) break;
      decoded += value.byteLength;
      ready.push(value);
      readyBytes += value.byteLength;
      if (readyBytes >= CHUNK_BYTES) yield gathered();
    }
    if (readyBytes > 0) yield gathered();
  } catch (e) {
    failed = true;
    if (begun && readyBytes > 0) yield gathered();
    throw e;
  } finally {
    reader.cancel().catch(() => {});
    writer.abort().catch(() => {});
    // The caller may go on with the same source, so a piece still on its way is
    // waited for. A failure is told at once.
    const ended = pieces.return(undefined);
    if (failed) ended.catch(() => {});
    else await ended;
  }
}

/** Deflate expands up to 1032 times, so this much input decodes to 8 MiB at most. */
const FEED_BYTES = 8 * 1024;
/** How much more than twice its output the input may take up at any point. A deflate block needs at most twice its data, but may also hold none. */
const MAX_WASTE = 2 * 1024 * 1024;
/** workerd's decoder gives 4 KiB at a time, and each chunk costs every stream after it a step. */
const CHUNK_BYTES = 64 * 1024;
/** Output that is ready reaches a read within two in workerd, and input at hand arrives in fewer than this. */
const READY_MICROTASKS = 8;

function pendingRead(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const read = { settled: false, result: reader.read(), settling: Promise.resolve() };
  read.result = read.result.catch((e: unknown) => {
    throw new Undecodable(e instanceof Error ? e.message : String(e));
  });
  const settle = () => {
    read.settled = true;
  };
  read.settling = read.result.then(settle, settle);
  return read;
}

async function microtasks(enough: () => boolean): Promise<void> {
  for (let i = 0; i < READY_MICROTASKS && !enough(); i++) await undefined;
}

function joined(chunks: Uint8Array[], bytes: number): Uint8Array {
  const all = new Uint8Array(bytes);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return all;
}

/** workerd refuses more than 10,000 timers at once, and a long input can start one for each piece. */
async function nextTurnOr(settling: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const turn = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 0);
  });
  try {
    await Promise.race([turn, settling]);
  } finally {
    clearTimeout(timer);
  }
}

async function within<T>(ms: number, result: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Undecodable("the data decodes to less than expected")), ms);
  });
  try {
    return await Promise.race([result, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function* cutTo(input: AsyncGenerator<Uint8Array>, bytes: number): AsyncGenerator<Uint8Array> {
  for await (const chunk of input) for (let at = 0; at < chunk.byteLength; at += bytes) yield chunk.subarray(at, at + bytes);
}
