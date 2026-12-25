/**
 * Where each path's record sits in a central directory too large to hold:
 * eight bytes a record, a 32-bit hash of the path over the record's offset in
 * the directory. The hash only narrows the search, so a lookup reads the
 * record it names and compares the path.
 */
export interface Locator {
  readonly bytes: number;
  /** Records with the hash of a later one: replaced by it, or rarely of another path. */
  readonly shadowed: number;
  /** In UTF-16 units. */
  readonly longestPath: number;
  /** Offsets of the records that may carry `path`, the last in the directory first. */
  candidates(path: string): Iterable<number>;
}

export function createLocatorBuilder(capacity: number, seed = (Math.random() * 0x1_0000_0000) >>> 0) {
  const cells = new BigUint64Array(capacity);
  let count = 0;
  let longestPath = 0;
  return {
    add(path: string, directoryOffset: number): void {
      longestPath = Math.max(longestPath, path.length);
      cells[count++] = (BigInt(hash(path, seed)) << 32n) | BigInt(directoryOffset);
    },
    build(): Locator {
      const sorted = cells.subarray(0, count).sort();
      let shadowed = 0;
      for (let i = 1; i < sorted.length; i++) if (sorted[i] >> 32n === sorted[i - 1] >> 32n) shadowed++;
      return {
        bytes: cells.byteLength,
        shadowed,
        longestPath,
        *candidates(path) {
          const wanted = BigInt(hash(path, seed));
          for (let i = lastWithHash(sorted, wanted); i >= 0 && sorted[i] >> 32n === wanted; i--) {
            yield Number(sorted[i] & 0xffff_ffffn);
          }
        },
      };
    },
  };
}

function lastWithHash(cells: BigUint64Array, wanted: bigint): number {
  let lo = 0;
  let hi = cells.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cells[mid] >> 32n > wanted) hi = mid;
    else lo = mid + 1;
  }
  return lo - 1;
}

function hash(path: string, seed: number): number {
  let h = seed;
  for (let i = 0; i < path.length; i++) {
    h = Math.imul(h ^ path.charCodeAt(i), 0x5bd1e995);
    h ^= h >>> 15;
  }
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
