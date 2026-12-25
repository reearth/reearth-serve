export const BLOCK = 512;

const NAME = 0;
const NAME_LENGTH = 100;
const SIZE = 124;
const CHECKSUM = 148;
const TYPE = 156;
const MAGIC = 257;
const PREFIX = 345;
const PREFIX_LENGTH = 155;
const TIMES = [345, 357];
const STAR_TRAILER = 508;
const NUMBERS = [[100, 8], [108, 8], [116, 8], [136, 12]] as const;
const DEVICE_NUMBERS = [[329, 8], [337, 8]] as const;

const SPACE = 0x20;
const SLASH = 0x2f;

export interface TarHeader {
  type: string;
  /** The prefix and name fields, not decoded: a later one may replace them. */
  name: Uint8Array;
  size: number;
}

export function isZero(block: Uint8Array): boolean {
  for (let i = 0; i < block.byteLength; i++) if (block[i] !== 0) return false;
  return true;
}

/**
 * A header block as Go's archive/tar reads it, or null for one it refuses and
 * for one whose fields leave room for a second reading.
 */
export function readTarHeader(block: Uint8Array): TarHeader | null {
  if (octal(block, CHECKSUM, 8) !== checksum(block)) return null;
  const magic = String.fromCharCode(...block.subarray(MAGIC, MAGIC + 8));
  const posix = magic.startsWith("ustar\0");
  const gnu = magic === "ustar  \0";
  if (!posix && !gnu && !isZero(block.subarray(MAGIC, MAGIC + 8))) return null;
  if (posix && String.fromCharCode(...block.subarray(STAR_TRAILER)) === "tar\0") return null;

  const size = numeric(block, SIZE, 12);
  if (size === null || size < 0 || !Number.isSafeInteger(size)) return null;
  for (const [at, length] of NUMBERS) if (numeric(block, at, length) === null) return null;
  if (posix || gnu) for (const [at, length] of DEVICE_NUMBERS) if (numeric(block, at, length) === null) return null;
  // Go takes GNU's two times for a ustar prefix when they are no numbers.
  if (gnu) for (const at of TIMES) if (block[at] !== 0 && numeric(block, at, 12) === null) return null;

  const name = text(block, NAME, NAME_LENGTH);
  const prefix = posix ? text(block, PREFIX, PREFIX_LENGTH) : new Uint8Array(0);
  return {
    type: String.fromCharCode(block[TYPE]),
    name: prefix.byteLength > 0 ? Uint8Array.of(...prefix, SLASH, ...name) : name,
    size,
  };
}

function checksum(block: Uint8Array): number {
  let sum = 8 * SPACE;
  for (let i = 0; i < BLOCK; i++) if (i < CHECKSUM || i >= CHECKSUM + 8) sum += block[i];
  return sum;
}

function text(block: Uint8Array, at: number, length: number): Uint8Array {
  const field = block.subarray(at, at + length);
  const end = field.indexOf(0);
  return field.slice(0, end < 0 ? length : end);
}

/** Digits between any spaces and NULs. Go stops at a NUL among the digits; here that is no number. */
function octal(block: Uint8Array, at: number, length: number): number | null {
  let end = at + length;
  while (at < end && (block[at] === 0 || block[at] === SPACE)) at++;
  while (end > at && (block[end - 1] === 0 || block[end - 1] === SPACE)) end--;
  let value = 0;
  for (; at < end; at++) {
    const digit = block[at] - 0x30;
    if (digit < 0 || digit > 7) return null;
    value = value * 8 + digit;
  }
  return value;
}

/** Octal, or GNU's base-256: two's complement under a set top bit, within Go's int64. */
function numeric(block: Uint8Array, at: number, length: number): number | null {
  if (!(block[at] & 0x80)) return octal(block, at, length);
  const negative = (block[at] & 0x40) !== 0;
  let value = 0n;
  for (let i = 0; i < length; i++) {
    const byte = negative ? block[at + i] ^ 0xff : block[at + i];
    value = (value << 8n) | BigInt(i === 0 ? byte & 0x7f : byte);
  }
  if (value >> 63n) return null;
  return Number(negative ? ~value : value);
}
