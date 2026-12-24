export interface ImageHeader {
  format: "jpeg" | "png" | "gif" | "webp";
  width: number;
  height: number;
  animated: boolean;
}

/**
 * Format and size from an encoded image's header, without decoding pixels.
 * Null for an unknown format, or a header too short or malformed to read.
 *
 * The answer bounds the memory a decoder is given, so it must be the size the
 * decoder will see. Anything a decoder might read differently is null, never a
 * guess.
 */
export function imageHeader(buffer: ArrayBuffer): ImageHeader | null {
  const header = parse(buffer);
  return header && header.width > 0 && header.height > 0 ? header : null;
}

function parse(buffer: ArrayBuffer): ImageHeader | null {
  const b = new Uint8Array(buffer);
  const v = new DataView(buffer);
  const ascii = (at: number, s: string) =>
    b.length >= at + s.length && [...s].every((ch, i) => b[at + i] === ch.charCodeAt(0));

  if (ascii(1, "PNG")) {
    if (!ascii(12, "IHDR") || b.length < 24) return null;
    return { format: "png", width: v.getUint32(16), height: v.getUint32(20), animated: false };
  }

  if (ascii(0, "GIF8") && b.length >= 10) {
    return { format: "gif", width: v.getUint16(6, true), height: v.getUint16(8, true), animated: false };
  }

  if (ascii(0, "RIFF") && ascii(8, "WEBP")) {
    const webp = (width: number, height: number, animated = false): ImageHeader => ({ format: "webp", width, height, animated });
    if (ascii(12, "VP8X") && b.length >= 30) {
      const u24 = (at: number) => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
      return webp(u24(24) + 1, u24(27) + 1, (b[20] & 0x02) !== 0);
    }
    if (ascii(12, "VP8L") && b.length >= 25) {
      return webp(1 + (((b[22] & 0x3f) << 8) | b[21]), 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)));
    }
    if (ascii(12, "VP8 ") && b.length >= 30) {
      return webp(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
    }
    return null;
  }

  if (b[0] === 0xff && b[1] === 0xd8) return parseJpeg(b, v);
  return null;
}

// Walks the marker segments to the first start-of-frame. Only markers whose
// segment has a length are stepped over: a decoder does not skip bytes after a
// parameterless one (TEM, RSTn), so reading a length there would let the file
// hide its real frame from this walk and show it a small one.
function parseJpeg(b: Uint8Array, v: DataView): ImageHeader | null {
  let i = 2;
  while (i + 9 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker >= 0xc0 && marker <= 0xc2) {
      return { format: "jpeg", width: v.getUint16(i + 7), height: v.getUint16(i + 5), animated: false };
    }
    const length = v.getUint16(i + 2);
    if (!hasSegment(marker) || length < 2) return null;
    i += 2 + length;
  }
  return null;
}

function hasSegment(marker: number): boolean {
  return (marker >= 0xe0 && marker <= 0xef) // APPn
    || marker === 0xfe // COM
    || marker === 0xdb // DQT
    || marker === 0xc4 // DHT
    || marker === 0xdd; // DRI
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  const bytes = (...parts: (number[] | string)[]) =>
    new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p))).buffer;

  test("reads PNG IHDR", () => {
    const png = bytes([0x89], "PNG\r\n\x1a\n", [0, 0, 0, 13], "IHDR", [0, 0, 0x0f, 0xa0, 0, 0, 0x0b, 0xb8]);
    expect(imageHeader(png)).toEqual({ format: "png", width: 4000, height: 3000, animated: false });
  });

  test("reads GIF logical screen", () => {
    expect(imageHeader(bytes("GIF89a", [0x40, 0x01, 0xf0, 0x00]))).toEqual({ format: "gif", width: 320, height: 240, animated: false });
  });

  test("reads JPEG SOF after an APP segment", () => {
    const jpeg = bytes(
      [0xff, 0xd8],
      [0xff, 0xe1, 0x00, 0x04, 0xaa, 0xbb], // APP1, 2 payload bytes
      [0xff, 0xc0, 0x00, 0x11, 0x08, 0x0b, 0xb8, 0x0f, 0xa0, 0x03],
    );
    expect(imageHeader(jpeg)).toEqual({ format: "jpeg", width: 4000, height: 3000, animated: false });
  });

  test("reads WebP VP8X canvas size", () => {
    const webp = bytes("RIFF", [0, 0, 0, 0], "WEBPVP8X", [10, 0, 0, 0], [0, 0, 0, 0], [0x9f, 0x0f, 0x00], [0xb7, 0x0b, 0x00]);
    expect(imageHeader(webp)).toEqual({ format: "webp", width: 4000, height: 3000, animated: false });
  });

  const SMALL_SOF = [0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03];
  const HUGE_SOF = [0xff, 0xc0, 0x00, 0x11, 0x08, 0xff, 0xff, 0xff, 0xff, 0x03];

  test.each([
    ["a parameterless marker", [0xff, 0x01]],
    ["a restart marker", [0xff, 0xd0]],
    ["a stuffed zero", [0xff, 0x00]],
    ["a segment shorter than its own length field", [0xff, 0xe1, 0x00, 0x00]],
  ])("a JPEG with %s before its frame is unreadable, not small", (_, prefix) => {
    const hidden = new Array(0xffff).fill(0xff);
    expect(imageHeader(bytes([0xff, 0xd8], prefix, HUGE_SOF, hidden.slice(0, 0xffc0 - HUGE_SOF.length), SMALL_SOF))).toBeNull();
  });

  test("a PNG whose first chunk is not IHDR is unreadable", () => {
    expect(imageHeader(bytes([0x89], "PNG\r\n\x1a\n", [0, 0, 0, 13], "tEXt", [0, 0, 0, 16, 0, 0, 0, 16]))).toBeNull();
  });

  test("a zero-sized image is unreadable", () => {
    expect(imageHeader(bytes("GIF89a", [0, 0, 0xf0, 0x00]))).toBeNull();
  });

  test("tells an animated WebP", () => {
    const webp = bytes("RIFF", [0, 0, 0, 0], "WEBPVP8X", [10, 0, 0, 0], [2, 0, 0, 0], [9, 0, 0], [9, 0, 0]);
    expect(imageHeader(webp)).toEqual({ format: "webp", width: 10, height: 10, animated: true });
  });

  test("returns null for unknown or truncated input", () => {
    expect(imageHeader(bytes("hello world"))).toBeNull();
    expect(imageHeader(bytes([0xff, 0xd8, 0xff]))).toBeNull();
  });
}
