const DEFLATE_WINDOW = 32 * 1024;

/**
 * What to feed a decoder in front of a deflate stream's bytes so that it can
 * start at bit `bit` of `first`: the window as a stored block, then empty
 * blocks that take up the bits of `first` already used. `first` is part of the
 * result unless `bit` is 0.
 */
export function resumePoint(window: Uint8Array, bit: number, first: number): Uint8Array {
  if (window.byteLength > DEFLATE_WINDOW) throw new RangeError("a deflate window holds at most 32 KiB");
  const [padding, used] = EMPTY_BLOCKS[bit];
  const out = new Uint8Array(STORED_HEADER + window.byteLength + padding.length);
  const view = new DataView(out.buffer);
  view.setUint16(1, window.byteLength, true);
  view.setUint16(3, ~window.byteLength & 0xffff, true);
  out.set(window, STORED_HEADER);
  out.set(padding, STORED_HEADER + window.byteLength);
  if (used > 0) out[out.byteLength - 1] |= first & (0xff << used);
  return out;
}

const STORED_HEADER = 5;

/** Per bit offset, blocks that decode to nothing and end that many bits into their last byte. */
const EMPTY_BLOCKS: [bytes: number[], used: number][] = Array.from({ length: 8 }, (_, bit) => {
  const bits: number[] = [];
  const put = (value: number, count: number) => {
    for (let i = 0; i < count; i++) bits.push((value >> i) & 1);
  };
  // A fixed block that holds only its end has 10 bits, so an odd offset takes a dynamic one, of 95.
  if (bit % 2 === 1) putEmptyDynamicBlock(put);
  while (bits.length % 8 !== bit) {
    put(0b010, 3);
    put(0, 7);
  }
  const bytes: number[] = Array(Math.ceil(bits.length / 8)).fill(0);
  bits.forEach((value, i) => (bytes[i >> 3] |= value << (i & 7)));
  return [bytes, bit];
});

/** Its only literal code is a one-bit end of block, and it has no distance code (RFC 1951, 3.2.7). */
function putEmptyDynamicBlock(put: (value: number, count: number) => void): void {
  put(0b100, 3);
  put(0, 5);
  put(0, 5);
  put(15, 4);
  const lengthOfCode: Record<number, number> = { 0: 2, 1: 2, 18: 1 };
  for (const symbol of [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]) put(lengthOfCode[symbol] ?? 0, 3);
  // 256 unused literals, as runs of 138 and 118 zeros.
  put(0, 1);
  put(138 - 11, 7);
  put(0, 1);
  put(118 - 11, 7);
  put(0b11, 2);
  put(0b01, 2);
  put(0, 1);
}
