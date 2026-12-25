const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

export interface BlockStart {
  /** Position in the stream, in bits. */
  bit: number;
  logical: number;
}

export interface Blocks {
  starts: BlockStart[];
  /** Where the last block ends, in bits. */
  endBit: number;
  size: number;
}

/** Where each block of a valid raw deflate stream starts. It follows the codes and decodes nothing. */
export function readBlocks(data: Uint8Array): Blocks {
  let position = 0;
  let size = 0;
  const starts: BlockStart[] = [];
  const bits = (count: number) => {
    let value = 0;
    for (let i = 0; i < count; i++, position++) value |= ((data[position >> 3] >> (position & 7)) & 1) << i;
    return value;
  };
  const codes = (lengths: number[]) => {
    const symbols = new Map<number, number>();
    let code = 0;
    for (let length = 1; length < 16; length++) {
      code <<= 1;
      lengths.forEach((l, symbol) => {
        if (l === length) symbols.set((1 << length) | code++, symbol);
      });
    }
    return () => {
      let read = 1;
      for (let length = 1; length < 16; length++) {
        read = (read << 1) | bits(1);
        const symbol = symbols.get(read);
        if (symbol !== undefined) return symbol;
      }
      throw new Error("not a deflate stream");
    };
  };
  const fixed = [Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)), Array<number>(30).fill(5)];
  const dynamic = () => {
    const literals = bits(5) + 257;
    const distances = bits(5) + 1;
    const lengthCodes = bits(4) + 4;
    const ordered = Array<number>(19).fill(0);
    for (const symbol of CODE_ORDER.slice(0, lengthCodes)) ordered[symbol] = bits(3);
    const next = codes(ordered);
    const lengths: number[] = [];
    while (lengths.length < literals + distances) {
      const symbol = next();
      if (symbol < 16) lengths.push(symbol);
      else if (symbol === 16) lengths.push(...Array<number>(3 + bits(2)).fill(lengths[lengths.length - 1]));
      else lengths.push(...Array<number>(symbol === 17 ? 3 + bits(3) : 11 + bits(7)).fill(0));
    }
    return [lengths.slice(0, literals), lengths.slice(literals)];
  };

  for (;;) {
    starts.push({ bit: position, logical: size });
    const last = bits(1);
    const type = bits(2);
    if (type === 0) {
      position = Math.ceil(position / 8) * 8;
      const length = bits(16);
      position += 16 + length * 8;
      size += length;
    } else {
      const [literal, distance] = (type === 1 ? fixed : dynamic()).map(codes);
      for (let symbol = literal(); symbol !== 256; symbol = literal()) {
        size += symbol < 256 ? 1 : LENGTH_BASE[symbol - 257] + bits(LENGTH_EXTRA[symbol - 257]);
        if (symbol > 256) bits(DISTANCE_EXTRA[distance()]);
      }
    }
    if (last) return { starts, endBit: position, size };
  }
}

export const blockStarts = (data: Uint8Array): BlockStart[] => readBlocks(data).starts;
