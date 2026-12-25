const FIXED = 10;
const EXTRA = 1 << 2;
const NAME = 1 << 3;
const COMMENT = 1 << 4;
const READ_BY_ALL = EXTRA | NAME | COMMENT;
/** Go refuses a name or comment that does not end within this many bytes, zlib does not. */
const MAX_TEXT = 512;

/** Checks the first header of a gzip file, given the file in pieces, against what Go's compress/gzip accepts. */
export function readGzipHeader() {
  let at = 0;
  let flags = 0;
  let extra = 0;
  let left = 0;
  let state: "fixed" | "extra-length" | "extra" | "text" | "done" = "fixed";
  const texts: number[] = [];

  const next = (): typeof state => {
    if (flags & EXTRA) {
      flags &= ~EXTRA;
      left = 2;
      return "extra-length";
    }
    left = MAX_TEXT;
    return texts.pop() === undefined ? "done" : "text";
  };

  const accept = (byte: number): boolean => {
    switch (state) {
      case "fixed":
        if ((at === 0 && byte !== 0x1f) || (at === 1 && byte !== 0x8b) || (at === 2 && byte !== 8)) return false;
        if (at === 3) {
          if (byte & ~READ_BY_ALL) return false;
          flags = byte;
          for (const flag of [COMMENT, NAME]) if (byte & flag) texts.push(flag);
        }
        if (++at === FIXED) state = next();
        return true;
      case "extra-length":
        extra |= byte << (8 * (2 - left));
        if (--left === 0) {
          left = extra;
          state = left > 0 ? "extra" : next();
        }
        return true;
      case "extra":
        if (--left === 0) state = next();
        return true;
      case "text":
        if (byte === 0) {
          state = next();
          return true;
        }
        return --left > 0;
      case "done":
        return true;
    }
  };

  return {
    /** False once the header is refused. */
    push(piece: Uint8Array): boolean {
      for (let i = 0; i < piece.byteLength && state !== "done"; i++) if (!accept(piece[i])) return false;
      return true;
    },
  };
}
