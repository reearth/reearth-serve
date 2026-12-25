/** As `MaxJPEGScans` in container/thumbnail/source/scans.go. Encoders write about ten. */
export const MAX_JPEG_SCANS = 100;

const SOF0 = 0xc0;
const RST0 = 0xd0;
const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;

/**
 * Whether a JPEG has more scans than a decoder should go through: it passes
 * over the whole image once per scan, so its size does not bound the time.
 * Walks the markers as libjpeg does, and as scans.go does in the container.
 * False for any other format, and for the start of a file that holds few.
 */
export function hasTooManyScans(buffer: ArrayBuffer): boolean {
  const b = new Uint8Array(buffer);
  if (b[0] !== 0xff || b[1] !== SOI) return false;
  let scans = 0;
  let i = 0;
  for (;;) {
    i = b.indexOf(0xff, i);
    if (i < 0 || i + 1 >= b.length) return false;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    i += 2;
    if (marker < SOF0 || (marker >= RST0 && marker <= SOI)) continue;
    if (marker === EOI) return false;
    if (marker === SOS && ++scans > MAX_JPEG_SCANS) return true;
    if (i + 1 >= b.length) return false;
    i += (b[i] << 8) | b[i + 1];
  }
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  const SCAN = [0xff, 0xda, 0x00, 0x04, 0x61, 0x62];
  const repeat = (part: number[], n: number) => Array.from({ length: n }, () => part).flat();
  const jpeg = (...parts: number[][]) => new Uint8Array([0xff, 0xd8, ...parts.flat()]).buffer;
  // A segment that holds 200 scan markers, as an embedded preview would.
  const segment = [0xff, 0xe1, 0x01, 0x92, ...repeat([0xff, 0xda], 200)];
  const over = MAX_JPEG_SCANS + 1;

  // The cases of container/thumbnail/source/scans_test.go.
  test.each([
    ["at the limit", jpeg(repeat(SCAN, MAX_JPEG_SCANS)), false],
    ["over the limit", jpeg(repeat(SCAN, over)), true],
    ["with data between", jpeg(repeat([...SCAN, 0x78, 0xff, 0x00, 0x79, 0xff, 0xd3, 0x7a], over)), true],
    ["with fill bytes", jpeg(repeat([0xff, 0xff, ...SCAN], over)), true],
    ["behind a reserved marker", jpeg(repeat([0xff, 0x02, ...SCAN], over)), true],
    ["behind a marker without length", jpeg(repeat([0xff, 0x01, ...SCAN], over)), true],
    ["markers inside a segment", jpeg(segment, SCAN, [0xff, 0xd9]), false],
    ["over the limit after a segment", jpeg(segment, repeat(SCAN, over)), true],
    ["a second image after the end", jpeg(SCAN, [0xff, 0xd9], repeat(SCAN, 200)), false],
    ["cut off inside a marker segment", jpeg([0xff, 0xe1]), false],
    ["cut off inside a marker", jpeg([0xff]), false],
    ["another format", new Uint8Array(repeat(SCAN, over)).buffer, false],
  ])("a JPEG with scans %s", (_, file, refused) => {
    expect(hasTooManyScans(file)).toBe(refused);
  });
}
