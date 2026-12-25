const READ_BYTES = 64 * 1024;

export interface Chunks {
  /** The next bytes, or null at the end. */
  next(): Promise<Uint8Array | null>;
  cancel(reason?: unknown): Promise<void>;
}

/**
 * Reads up to 64 KiB at a time where the stream takes a buffer to fill. workerd
 * fills 4 KiB when it is given none, and each read costs CPU.
 */
export function chunksOf(body: ReadableStream<Uint8Array>): Chunks {
  const cancel = (reader: ReadableStreamGenericReader) => (reason?: unknown) => reader.cancel(reason);
  const filling = bufferedReader(body);
  if (filling) {
    return {
      cancel: cancel(filling),
      async next() {
        const { done, value } = await filling.read(new Uint8Array(READ_BYTES));
        return done ? null : value;
      },
    };
  }
  const reader = body.getReader();
  return {
    cancel: cancel(reader),
    async next() {
      const { done, value } = await reader.read();
      return done ? null : value;
    },
  };
}

function bufferedReader(body: ReadableStream<Uint8Array>): ReadableStreamBYOBReader | null {
  try {
    return body.getReader({ mode: "byob" });
  } catch {
    return null;
  }
}

export async function* allOf(chunks: Chunks): AsyncGenerator<Uint8Array> {
  for (let chunk = await chunks.next(); chunk; chunk = await chunks.next()) yield chunk;
}
