import { deflateRawSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { inflate, type InflateOptions } from "./inflate";
import { resumePoint } from "./resume";
import { blockStarts } from "./testing/deflate-blocks";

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

let seed = 1;
const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0).toString(36);
const text = Buffer.from(Array.from({ length: 60_000 }, () => `<pos>${random()}</pos>`).join("\n"));
// A low memLevel makes hundreds of small blocks, so that some start at every bit whichever zlib Node was built with.
const raw = deflateRawSync(text, { memLevel: 4 });
const starts = blockStarts(raw).filter(({ logical }) => logical > 0);

describe("decoding from the middle of a deflate stream", () => {
  test.each([0, 1, 2, 3, 4, 5, 6, 7])("starts at bit %i of a byte, with and without the end of the stream", async (bit) => {
    const at = starts.filter((s) => s.bit % 8 === bit);
    expect(at.length).toBeGreaterThan(0);
    for (const { bit: position, logical } of at.slice(0, 3)) {
      const start = position >> 3;
      const window = text.subarray(Math.max(0, logical - 32 * 1024), logical);
      const input = () => pieces(resumePoint(window, bit, raw[start]), raw.subarray(start + (bit > 0 ? 1 : 0)));
      const want = text.subarray(logical);
      expect((await decoded(input(), { format: "deflate-raw", toEnd: true })).subarray(window.byteLength).equals(want)).toBe(true);

      const next = starts.find((s) => s.logical > logical);
      if (!next) continue;
      const cut = pieces(resumePoint(window, bit, raw[start]), raw.subarray(start + (bit > 0 ? 1 : 0), Math.ceil(next.bit / 8)));
      const length = window.byteLength + next.logical - logical;
      expect((await decoded(cut, { format: "deflate-raw", toEnd: false }, length)).subarray(window.byteLength).equals(text.subarray(logical, next.logical))).toBe(true);
    }
  });

  test("a window past 32 KiB is refused", () => {
    expect(() => resumePoint(new Uint8Array(32 * 1024 + 1), 0, 0)).toThrow(RangeError);
  });
});
