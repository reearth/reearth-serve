export const bytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

export function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** Delivers `chunks`, then fails with `error`. */
export function failingStream(error: Error, ...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  const pending = [...chunks];
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = pending.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.error(error);
    },
  });
}

export async function readBytes(body: ReadableStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

export async function readText(body: ReadableStream): Promise<string> {
  return new TextDecoder().decode(await readBytes(body));
}
