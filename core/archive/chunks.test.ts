import { describe, expect, test } from "vitest";
import { allOf, chunksOf } from "./chunks";

const data = Uint8Array.from({ length: 200_000 }, (_, i) => i * 7);

async function lengths(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of allOf(chunksOf(stream))) chunks.push(chunk);
  expect(Buffer.concat(chunks).equals(data)).toBe(true);
  return chunks.map((c) => c.byteLength);
}

/** Gives `piece` bytes a read, or as many as the reader has room for. */
function source(type: "bytes" | undefined, piece: number, end: (c: { close(): void; error(e: unknown): void }) => void = (c) => c.close()) {
  const state = { canceled: undefined as unknown };
  let at = 0;
  const pull = (c: ReadableStreamDefaultController<Uint8Array> | ReadableByteStreamController) => {
    const byob = "byobRequest" in c ? c.byobRequest : null;
    const view = byob?.view as Uint8Array<ArrayBuffer> | undefined;
    const next = data.slice(at, at + (view ? view.byteLength : piece));
    at += next.byteLength;
    if (next.byteLength === 0) {
      end(c);
      byob?.respond(0);
    } else if (view) {
      view.set(next);
      byob!.respond(next.byteLength);
    } else c.enqueue(next as Uint8Array<ArrayBuffer>);
  };
  const cancel = (reason: unknown) => void (state.canceled = reason);
  const stream = type ? new ReadableStream({ type, pull, cancel }) : new ReadableStream<Uint8Array>({ pull, cancel });
  return { stream: stream as ReadableStream<Uint8Array>, state };
}

describe("chunksOf", () => {
  test("fills 64 KiB at a time from a stream that takes a buffer", async () => {
    expect(await lengths(source("bytes", 4096).stream)).toEqual([65_536, 65_536, 65_536, 3_392]);
  });

  test("takes the chunks of any other stream as they come", async () => {
    expect(await lengths(source(undefined, 50_000).stream)).toEqual([50_000, 50_000, 50_000, 50_000]);
  });

  test.each(["bytes", undefined] as const)("passes on a cancel and a failure (%s)", async (type) => {
    const left = source(type, 4096);
    const chunks = chunksOf(left.stream);
    await chunks.next();
    await chunks.cancel("the client left");
    expect(left.state.canceled).toBe("the client left");

    const failing = new ReadableStream({ type: type as "bytes", pull: (c: ReadableByteStreamController) => c.error(new Error("storage is down")) });
    await expect(chunksOf(failing as ReadableStream<Uint8Array>).next()).rejects.toThrow("storage is down");
  });
});
