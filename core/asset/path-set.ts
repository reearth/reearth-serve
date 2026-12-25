/**
 * A set of paths in 16 to 32 bytes each, however long they are, so that the
 * million paths of a large archive fit in a Worker. It holds 53-bit hashes: the
 * chance that it claims any of a thousand paths it was never given, among a
 * million it was, is about one in ten million. The hashes are keyed, so that
 * nobody can choose paths that share a slot.
 */
export class PathSet {
  private slots = new Float64Array(1024);
  private count = 0;
  private readonly key = crypto.getRandomValues(new Uint32Array(2));

  add(path: string): void {
    if ((this.count + 1) * 2 > this.slots.length) this.grow();
    this.insert(hash53(path, this.key) + 1);
  }

  has(path: string): boolean {
    const value = hash53(path, this.key) + 1;
    return this.slots[this.slotOf(value)] === value;
  }

  private insert(value: number): void {
    const slot = this.slotOf(value);
    if (this.slots[slot] === value) return;
    this.slots[slot] = value;
    this.count++;
  }

  private slotOf(value: number): number {
    const mask = this.slots.length - 1;
    let slot = value % this.slots.length;
    while (this.slots[slot] !== 0 && this.slots[slot] !== value) slot = (slot + 1) & mask;
    return slot;
  }

  private grow(): void {
    const old = this.slots;
    this.slots = new Float64Array(old.length * 2);
    this.count = 0;
    for (const value of old) if (value !== 0) this.insert(value);
  }
}

/** HalfSipHash-1-3 over UTF-16 code units, cut to 53 bits. */
export function hash53(text: string, [k0, k1]: Uint32Array): number {
  let v0 = k0;
  let v1 = k1 ^ 0xee;
  let v2 = k0 ^ 0x6c796765;
  let v3 = k1 ^ 0x74656462;
  const rounds = (count: number) => {
    for (let i = 0; i < count; i++) {
      v0 = (v0 + v1) | 0;
      v1 = rotate(v1, 5) ^ v0;
      v0 = rotate(v0, 16);
      v2 = (v2 + v3) | 0;
      v3 = rotate(v3, 8) ^ v2;
      v0 = (v0 + v3) | 0;
      v3 = rotate(v3, 7) ^ v0;
      v2 = (v2 + v1) | 0;
      v1 = rotate(v1, 13) ^ v2;
      v2 = rotate(v2, 16);
    }
  };
  const compress = (word: number) => {
    v3 ^= word;
    rounds(1);
    v0 ^= word;
  };
  const pairs = text.length >> 1;
  for (let i = 0; i < pairs; i++) compress(text.charCodeAt(2 * i) | (text.charCodeAt(2 * i + 1) << 16));
  compress(((text.length * 2) << 24) | (text.length % 2 === 1 ? text.charCodeAt(text.length - 1) : 0));
  v2 ^= 0xee;
  rounds(3);
  const low = v1 ^ v3;
  v1 ^= 0xdd;
  rounds(3);
  const high = v1 ^ v3;
  return (high >>> 0) * 2 ** 21 + (low >>> 11);
}

function rotate(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}
