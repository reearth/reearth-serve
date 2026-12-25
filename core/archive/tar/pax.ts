const SPACE = 0x20;
const EQUALS = 0x3d;
const NEWLINE = 0x0a;
const LENGTH = /^[1-9]\d{0,7}$/;
const INTEGER = /^-?\d{1,18}$/;
const TIME = /^-?\d{1,18}(\.\d*)?$/;
const SIZE = /^\d{1,15}$/;
/** Go refuses a NUL in these, and reads none of them but `path` further. */
const STRINGS = new Set(["path", "linkpath", "uname", "gname"]);

const latin1 = new TextDecoder("latin1");

export interface PaxRecords {
  path?: Uint8Array;
  size?: number;
}

/**
 * The records of a PAX header that change what an entry is. Null when one is
 * malformed, given twice, or describes a sparse file.
 */
export function readPax(body: Uint8Array): PaxRecords | null {
  const records: PaxRecords = {};
  const seen = new Set<string>();
  for (let at = 0; at < body.byteLength; ) {
    const space = body.indexOf(SPACE, at);
    if (space < 0) return null;
    const digits = latin1.decode(body.subarray(at, space));
    if (!LENGTH.test(digits)) return null;
    const end = at + Number(digits);
    if (end > body.byteLength || end <= space + 1 || body[end - 1] !== NEWLINE) return null;
    const equals = body.indexOf(EQUALS, space + 1);
    if (equals <= space + 1 || equals >= end) return null;
    const key = latin1.decode(body.subarray(space + 1, equals));
    const value = body.slice(equals + 1, end - 1);
    if (key.includes("\0") || key.startsWith("GNU.sparse.") || seen.has(key)) return null;
    if (STRINGS.has(key) && value.includes(0)) return null;
    seen.add(key);
    if (!apply(records, key, value)) return null;
    at = end;
  }
  return records;
}

function apply(records: PaxRecords, key: string, value: Uint8Array): boolean {
  switch (key) {
    case "path":
      records.path = value;
      return value.byteLength > 0;
    case "size": {
      const digits = latin1.decode(value);
      records.size = Number(digits);
      return SIZE.test(digits);
    }
    case "uid":
    case "gid":
      return value.byteLength === 0 || INTEGER.test(latin1.decode(value));
    case "atime":
    case "mtime":
    case "ctime":
      return value.byteLength === 0 || TIME.test(latin1.decode(value));
    default:
      return true;
  }
}
