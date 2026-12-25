import type { Hasher } from "./hash";
import type { ExactHashes } from "./model";

export type VerifiedStream<E> = {
  stream: ReadableStream<Uint8Array>;
  /** Why the stream failed, when it was the check that failed it. */
  refusal(): E | null;
};

export type Check<E> = {
  update(bytes: Uint8Array): void;
  /** Runs once every byte was seen. */
  finish(): E | null | Promise<E | null>;
};

/**
 * Passes `source` through and errors when the check refuses it. The last piece
 * is held back until the check passed, so a reader that stops at an expected
 * length never takes a refused body for a whole one. An empty body has no
 * piece to hold back, so with `size` 0 the check runs before this resolves.
 */
export async function verifiedStream<E>(source: ReadableStream<Uint8Array>, size: number, check: Check<E>): Promise<VerifiedStream<E>> {
  const reader = source.getReader();
  let held: Uint8Array | null = null;
  let ended = false;
  let refused: E | null = null;

  async function next(): Promise<Uint8Array | null> {
    while (!ended) {
      const { done, value } = await reader.read();
      const ready = held;
      if (done) {
        refused = await check.finish();
        if (refused !== null) throw new Error("the body was refused");
        ended = true;
        return ready;
      }
      if (value.length === 0) continue;
      check.update(value);
      held = value;
      if (ready) return ready;
    }
    return null;
  }

  let first: Promise<Uint8Array | null> | null = size === 0 ? next() : null;
  await first?.catch(() => null);
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const piece = await (first ?? next());
      first = null;
      if (piece) controller.enqueue(piece);
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
  return { stream, refusal: () => refused };
}

/** The digest of what `hasher` will have seen. Read it only once the stream it watches has ended. */
export function hashesOnceRead(hasher: Hasher): ExactHashes {
  return {
    get md5() { return hasher.digest().md5; },
    get crc32c() { return hasher.digest().crc32c; },
  };
}

if (import.meta.vitest) {
  const { describe, test, expect } = import.meta.vitest;
  const { createHasher, hexOf } = await import("./hash");
  const text = (s: string) => new TextEncoder().encode(s);
  const of = (...pieces: string[]) => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(text(piece));
      controller.close();
    },
  });
  const verdict = (refusal: string | null) => ({ update: () => {}, finish: async () => refusal });

  describe("verifiedStream", () => {
    test("passes every byte in order when the check agrees", async () => {
      const { stream, refusal } = await verifiedStream(of("ab", "", "cd", "e"), 5, verdict(null));
      expect(await new Response(stream).text()).toBe("abcde");
      expect(refusal()).toBeNull();
    });

    test("a refused body errors before its last piece is given", async () => {
      const { stream, refusal } = await verifiedStream(of("ab", "cd"), 4, verdict("no"));
      const reader = stream.getReader();
      expect((await reader.read()).value).toEqual(text("ab"));
      await expect(reader.read()).rejects.toThrow("refused");
      expect(refusal()).toBe("no");
    });

    test("an empty body is judged before it is read", async () => {
      const { stream, refusal } = await verifiedStream(of(), 0, verdict("no"));
      expect(refusal()).toBe("no");
      await expect(new Response(stream).text()).rejects.toThrow("refused");
      expect(await new Response((await verifiedStream(of(), 0, verdict(null))).stream).text()).toBe("");
    });

    test("a body declared empty that is not still arrives whole, for the length check behind it", async () => {
      const { stream } = await verifiedStream(of("ab", "cd"), 0, verdict(null));
      expect(await new Response(stream).text()).toBe("abcd");
    });
  });

  test("hashesOnceRead gives the digest at the time it is read", () => {
    const hasher = createHasher();
    const hashes = hashesOnceRead(hasher);
    hasher.update(text("abc"));
    expect(hexOf(hashes.md5)).toBe("900150983cd24fb0d6963f7d28e17f72");
  });
}
