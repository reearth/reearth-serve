import { base64Of, createHasher, fromBase64 } from "./hash";

/**
 * The checksums S3 clients send. WebCrypto hashes only a whole buffer and has
 * no CRC, and a body here is a stream, so each algorithm runs incrementally.
 */
export const CHECKSUM_ALGORITHMS = ["crc32", "crc32c", "crc64nvme", "sha1", "sha256"] as const;
export type ChecksumAlgorithm = (typeof CHECKSUM_ALGORITHMS)[number];

/** `value` is the base64 of the digest's big-endian bytes. */
export type Checksum = { algorithm: ChecksumAlgorithm; value: string };

export type Digester = {
  update(bytes: Uint8Array): void;
  /** Ends the digest; call it once. */
  digest(): Uint8Array<ArrayBuffer>;
};

const DIGEST_BYTES: Record<ChecksumAlgorithm, number> = { crc32: 4, crc32c: 4, crc64nvme: 8, sha1: 20, sha256: 32 };

export function parseChecksum(algorithm: ChecksumAlgorithm, value: string): Checksum | null {
  try {
    return fromBase64(value).length === DIGEST_BYTES[algorithm] && base64Of(fromBase64(value)) === value ? { algorithm, value } : null;
  } catch {
    return null;
  }
}

export function digesterOf(algorithm: ChecksumAlgorithm): Digester {
  switch (algorithm) {
    case "crc32": return crc32();
    case "crc32c": return crc32c();
    case "crc64nvme": return crc64nvme();
    case "sha1": return sha1();
    case "sha256": return sha256();
  }
}

export function checksumOf(algorithm: ChecksumAlgorithm, bytes: Uint8Array): Checksum {
  const digester = digesterOf(algorithm);
  digester.update(bytes);
  return { algorithm, value: base64Of(digester.digest()) };
}

function bigEndian(...words: number[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((word, i) => view.setUint32(i * 4, word >>> 0, false));
  return bytes;
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  return c;
});

function crc32(): Digester {
  let c = 0xffffffff;
  return {
    update(b) {
      for (let i = 0; i < b.length; i++) c = CRC32_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    },
    digest: () => bigEndian(~c),
  };
}

function crc32c(): Digester {
  const hasher = createHasher();
  return { update: hasher.update, digest: () => bigEndian(hasher.digest().crc32c) };
}

const CRC64_HI = new Uint32Array(256);
const CRC64_LO = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = BigInt(n);
  for (let k = 0; k < 8; k++) c = c & 1n ? (c >> 1n) ^ 0x9a6c9329ac4bc9b5n : c >> 1n;
  CRC64_HI[n] = Number(c >> 32n);
  CRC64_LO[n] = Number(c & 0xffffffffn);
}

function crc64nvme(): Digester {
  let hi = 0xffffffff;
  let lo = 0xffffffff;
  return {
    update(b) {
      for (let i = 0; i < b.length; i++) {
        const t = (lo ^ b[i]) & 0xff;
        lo = CRC64_LO[t] ^ ((lo >>> 8) | (hi << 24));
        hi = CRC64_HI[t] ^ (hi >>> 8);
      }
    },
    digest: () => bigEndian(~hi, ~lo),
  };
}

/** The 64-byte block buffering and length padding SHA-1 and SHA-256 share. */
function sha(state: Uint32Array, block: (bytes: Uint8Array, at: number) => void): Digester {
  const buffer = new Uint8Array(64);
  let buffered = 0;
  let length = 0;
  return {
    update(bytes) {
      length += bytes.length;
      let i = 0;
      if (buffered > 0) {
        i = Math.min(64 - buffered, bytes.length);
        buffer.set(bytes.subarray(0, i), buffered);
        buffered += i;
        if (buffered < 64) return;
        block(buffer, 0);
        buffered = 0;
      }
      for (; i + 64 <= bytes.length; i += 64) block(bytes, i);
      buffer.set(bytes.subarray(i), 0);
      buffered = bytes.length - i;
    },
    digest() {
      const pad = new Uint8Array(buffered < 56 ? 64 : 128);
      pad.set(buffer.subarray(0, buffered));
      pad[buffered] = 0x80;
      const view = new DataView(pad.buffer);
      view.setUint32(pad.length - 8, Math.floor(length / 0x20000000), false);
      view.setUint32(pad.length - 4, (length * 8) >>> 0, false);
      for (let at = 0; at < pad.length; at += 64) block(pad, at);
      return bigEndian(...state);
    },
  };
}

const wordAt = (b: Uint8Array, at: number) => (b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3];

function sha1(): Digester {
  const h = Uint32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0);
  const w = new Int32Array(80);
  return sha(h, (bytes, at) => {
    for (let i = 0; i < 16; i++) w[i] = wordAt(bytes, at + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h[0] | 0, b = h[1] | 0, c = h[2] | 0, d = h[3] | 0, e = h[4] | 0;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? ((b & c) | (~b & d)) + 0x5a827999
        : i < 40 ? (b ^ c ^ d) + 0x6ed9eba1
          : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc
            : (b ^ c ^ d) + 0xca62c1d6;
      const t = (((a << 5) | (a >>> 27)) + f + e + w[i]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = t;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
  });
}

const PRIMES = (() => {
  const primes: number[] = [];
  for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p !== 0)) primes.push(n);
  return primes;
})();
/** The first 32 bits of the fraction of `root`, by integer search, since Math.cbrt may differ in its last bit. */
function fraction(prime: number, power: 2n | 3n): number {
  const target = BigInt(prime) << (32n * power);
  let low = 0n;
  let high = BigInt(prime) << 32n;
  while (low < high) {
    const mid = (low + high + 1n) >> 1n;
    if (mid ** power <= target) low = mid;
    else high = mid - 1n;
  }
  return Number(low & 0xffffffffn);
}
const SHA256_K = Int32Array.from(PRIMES, (p) => fraction(p, 3n));
const SHA256_H = Uint32Array.from(PRIMES.slice(0, 8), (p) => fraction(p, 2n));

function sha256(): Digester {
  const state = SHA256_H.slice();
  const w = new Int32Array(64);
  return sha(state, (bytes, at) => {
    for (let i = 0; i < 16; i++) w[i] = wordAt(bytes, at + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = state[0] | 0, b = state[1] | 0, c = state[2] | 0, d = state[3] | 0;
    let e = state[4] | 0, f = state[5] | 0, g = state[6] | 0, h = state[7] | 0;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    state[4] += e;
    state[5] += f;
    state[6] += g;
    state[7] += h;
  });
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const { createHash } = await import("node:crypto");
  const { crc32: zlibCrc32 } = await import("node:zlib");
  const check = new TextEncoder().encode("123456789");

  /** The CRC catalogue's check value of each algorithm. */
  test.each([
    ["crc32", "y/Q5Jg=="],
    ["crc32c", "4waSgw=="],
    ["crc64nvme", "rosUhgp5mIg="],
  ] as const)("%s of 123456789", (algorithm, value) => {
    expect(checksumOf(algorithm, check)).toEqual({ algorithm, value });
  });

  test("every algorithm agrees with a known implementation at each length around a block, split anywhere", () => {
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => (i * 131 + 7) & 0xff);
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 128, 200, 300]) {
      const body = bytes.subarray(0, length);
      for (const cut of [0, 1, Math.floor(length / 2), length]) {
        const digest = (algorithm: ChecksumAlgorithm) => {
          const digester = digesterOf(algorithm);
          digester.update(body.subarray(0, cut));
          digester.update(body.subarray(cut));
          return Buffer.from(digester.digest()).toString("hex");
        };
        expect(digest("sha1")).toBe(createHash("sha1").update(body).digest("hex"));
        expect(digest("sha256")).toBe(createHash("sha256").update(body).digest("hex"));
        expect(digest("crc32")).toBe(zlibCrc32(body).toString(16).padStart(8, "0"));
      }
    }
  });

  test("a value of another length, or not canonical base64, is no checksum", () => {
    expect(parseChecksum("crc32", "y/Q5Jg==")).toEqual({ algorithm: "crc32", value: "y/Q5Jg==" });
    for (const value of ["", "y/Q5", "y/Q5Jh==", "rosUhgp5mIg=", "****"]) expect(parseChecksum("crc32", value)).toBeNull();
  });
}
