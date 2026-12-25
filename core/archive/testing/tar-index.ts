import { crc32, deflateRawSync } from "node:zlib";
import { readBlocks } from "./deflate-blocks";

/**
 * Archives and container indexes for tests, encoded from the format's
 * description and sharing nothing with the extractor or the reader. The caller
 * may change any field before the checksums are made.
 */
const BLOCK = 512;
const utf8 = new TextEncoder();

export interface TarFile {
  name: string;
  data?: Uint8Array;
  type?: string;
}

const octal = (value: number, digits: number) => value.toString(8).padStart(digits, "0");

export function tarHeader({ name, data, type = "0" }: TarFile, fields: Record<number, string | Uint8Array> = {}): Uint8Array {
  const h = new Uint8Array(BLOCK);
  const put = (at: number, value: string | Uint8Array) => h.set(typeof value === "string" ? Buffer.from(value, "latin1") : value, at);
  put(0, Buffer.from(name).subarray(0, 100));
  put(100, "0000644\0" + "0000000\0" + "0000000\0" + `${octal(data?.byteLength ?? 0, 11)}\0` + "00000000000\0");
  put(156, type);
  put(257, "ustar\x0000");
  for (const [at, value] of Object.entries(fields)) put(Number(at), value);
  if (fields[148] === undefined) {
    h.fill(0x20, 148, 156);
    put(148, `${octal(h.reduce((sum, b) => sum + b, 0), 6)}\0 `);
  }
  return h;
}

export function padded(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(data.byteLength / BLOCK) * BLOCK);
  out.set(data);
  return out;
}

export const END = new Uint8Array(2 * BLOCK);

export function concat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

export function tarOf(files: TarFile[]): Uint8Array {
  return concat(...files.flatMap((f) => [tarHeader(f), padded(f.data ?? new Uint8Array(0))]), END);
}

export function pax(records: Record<string, string> | Uint8Array, type = "x"): Uint8Array {
  const body = records instanceof Uint8Array ? records : concat(...Object.entries(records).map(([key, value]) => paxRecord(key, value)));
  return concat(tarHeader({ name: "PaxHeaders/x", data: body, type }), padded(body));
}

function paxRecord(key: string, value: string): Uint8Array {
  const rest = utf8.encode(` ${key}=${value}\n`);
  let length = rest.byteLength + 1;
  while (String(length).length + rest.byteLength !== length) length = String(length).length + rest.byteLength;
  return concat(utf8.encode(String(length)), rest);
}

export function gzipOf(data: Uint8Array, raw = new Uint8Array(deflateRawSync(data))): Uint8Array {
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(data), 0);
  trailer.writeUInt32LE(data.byteLength >>> 0, 4);
  return concat(Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255), raw, trailer);
}

export interface SegmentFields {
  logical: number;
  data: number;
  dataLength: number;
  length: number;
  crc32: number;
  bit: number;
  flags: number;
  window: Uint8Array;
  windowOffset?: number;
  windowLength?: number;
  windowCrc?: number;
  reserved?: number;
}

export interface EntryFields {
  path: string | Uint8Array;
  offset: number;
  size: number;
  crc32: number;
}

export interface IndexFields {
  format: number;
  etag: string;
  rootPrefix: string;
  recordsSeen: number;
  sourceSize: number;
  logicalSize: number;
  dataSize: number;
  entries: EntryFields[];
  segments: SegmentFields[];
  /** Change the encoded parts before their checksums are made. */
  entryRecord?: (record: DataView, i: number) => void;
  entryFence?: (fence: DataView) => void;
  segmentFence?: (fence: DataView) => void;
  header?: (header: DataView) => void;
}

const FORMATS = { tar: 2, "tar.gz": 3, pack: 4 };
const viewOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

export function encodeIndexV2(x: IndexFields): Uint8Array {
  const paths = x.entries.map(({ path }) => (typeof path === "string" ? utf8.encode(path) : path));
  const root = utf8.encode(x.rootPrefix);
  const pages: Uint8Array[] = [];
  const firsts: Uint8Array[] = [];
  for (let p = 0; p < x.entries.length; p += 256) {
    const names = paths.slice(p, p + 256);
    let heap = 0;
    const records = names.map((name, k) => {
      const { offset, size, crc32: crc } = x.entries[p + k];
      const r = new DataView(new ArrayBuffer(52));
      r.setUint32(0, heap, true);
      r.setUint32(12, crc, true);
      r.setFloat64(16, size, true);
      r.setFloat64(24, size, true);
      r.setFloat64(32, offset, true);
      r.setUint32(40, p + k, true);
      r.setUint32(44, name.byteLength, true);
      x.entryRecord?.(r, p + k);
      heap += name.byteLength;
      return new Uint8Array(r.buffer);
    });
    pages.push(concat(...records, ...names));
    firsts.push(names[0]);
  }
  const fenceEnd = 160 + root.byteLength + pages.length * 20 + firsts.reduce((n, f) => n + f.byteLength, 0);
  const entryFence = new DataView(new ArrayBuffer(pages.length * 20));
  let at = fenceEnd;
  pages.forEach((page, p) => {
    entryFence.setFloat64(p * 20, at, true);
    entryFence.setUint32(p * 20 + 8, page.byteLength, true);
    entryFence.setUint32(p * 20 + 12, crc32(page), true);
    entryFence.setUint32(p * 20 + 16, firsts[p].byteLength, true);
    at += page.byteLength;
  });
  x.entryFence?.(entryFence);
  const fence = concat(root, new Uint8Array(entryFence.buffer), ...firsts);

  const segmentFenceAt = at;
  const segmentPages = Math.ceil(x.segments.length / 512);
  let pageAt = segmentFenceAt + segmentPages * 24;
  let windowAt = pageAt + x.segments.length * 48;
  const records = x.segments.map((s) => {
    const r = new DataView(new ArrayBuffer(48));
    r.setFloat64(0, s.logical, true);
    r.setFloat64(8, s.data, true);
    r.setFloat64(16, s.windowOffset ?? (s.window.byteLength > 0 ? windowAt : 0), true);
    r.setUint32(24, s.dataLength, true);
    r.setUint32(28, s.length, true);
    r.setUint32(32, s.crc32, true);
    r.setUint32(36, s.windowCrc ?? crc32(s.window), true);
    r.setUint16(40, s.windowLength ?? s.window.byteLength, true);
    r.setUint8(42, s.bit);
    r.setUint8(43, s.flags);
    r.setUint32(44, s.reserved ?? 0, true);
    windowAt += s.window.byteLength;
    return new Uint8Array(r.buffer);
  });
  const segmentFence = new DataView(new ArrayBuffer(segmentPages * 24));
  for (let p = 0; p < segmentPages; p++) {
    const page = concat(...records.slice(p * 512, (p + 1) * 512));
    segmentFence.setFloat64(p * 24, pageAt, true);
    segmentFence.setFloat64(p * 24 + 8, x.segments[p * 512].logical, true);
    segmentFence.setUint32(p * 24 + 16, page.byteLength, true);
    segmentFence.setUint32(p * 24 + 20, crc32(page), true);
    pageAt += page.byteLength;
  }
  x.segmentFence?.(segmentFence);

  const header = new Uint8Array(160);
  const h = viewOf(header);
  header.set(utf8.encode("SRVCIDX2"));
  h.setUint16(8, 2, true);
  h.setUint8(10, x.format);
  h.setUint16(12, 256, true);
  h.setUint16(14, root.byteLength, true);
  h.setUint32(16, x.entries.length, true);
  h.setUint32(20, pages.length, true);
  [x.recordsSeen, x.sourceSize, x.logicalSize, x.dataSize, segmentFenceAt, fenceEnd].forEach((n, i) => h.setFloat64(24 + i * 8, n, true));
  h.setUint32(72, crc32(fence), true);
  h.setUint8(76, x.etag.length);
  header.set(utf8.encode(x.etag).subarray(0, 44), 80);
  h.setUint32(124, x.segments.length, true);
  h.setUint32(128, crc32(new Uint8Array(segmentFence.buffer)), true);
  x.header?.(h);
  h.setUint32(156, crc32(header.subarray(0, 156)), true);
  return concat(header, fence, ...pages, new Uint8Array(segmentFence.buffer), ...records, ...x.segments.map((s) => s.window));
}

export interface IndexedArchive {
  fields: IndexFields;
  original: Uint8Array;
  pack?: Uint8Array;
}

const sortedByPath = (entries: EntryFields[]) => entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

function tarEntries(files: TarFile[]): EntryFields[] {
  let at = 0;
  return sortedByPath(files.map(({ name, data = new Uint8Array(0) }) => {
    const entry = { path: name, offset: at + BLOCK, size: data.byteLength, crc32: crc32(data) };
    at += BLOCK + padded(data).byteLength;
    return entry;
  }));
}

/** The etag is that of the storage the tests use, set once the original is put. */
const fieldsOf = (format: keyof typeof FORMATS, original: Uint8Array, files: TarFile[], rest: Pick<IndexFields, "logicalSize" | "dataSize" | "entries" | "segments">): IndexFields => ({
  format: FORMATS[format], etag: "", rootPrefix: "", recordsSeen: files.length, sourceSize: original.byteLength, ...rest,
});

export function indexedTar(files: TarFile[]): IndexedArchive {
  const original = tarOf(files);
  const size = original.byteLength;
  return { original, fields: fieldsOf("tar", original, files, { logicalSize: size, dataSize: size, entries: tarEntries(files), segments: [] }) };
}

/** A tar.gz in members that each hold `memberBytes` of the tar, with a segment at every block that starts after `segmentBytes`. */
export function indexedTarGz(
  files: TarFile[],
  { memberBytes = Infinity, segmentBytes = 0, deflate = (data: Uint8Array) => new Uint8Array(deflateRawSync(data)) } = {},
): IndexedArchive {
  const tar = tarOf(files);
  const members: Uint8Array[] = [];
  const segments: SegmentFields[] = [];
  let fileAt = 0;
  for (let from = 0; from < tar.byteLength; from += memberBytes) {
    const data = tar.subarray(from, Math.min(from + memberBytes, tar.byteLength));
    const raw = deflate(data);
    const member = gzipOf(data, raw);
    const { starts, endBit } = readBlocks(raw);
    const chosen = [starts[0]];
    for (const s of starts) if (s.logical - chosen[chosen.length - 1].logical >= Math.max(1, segmentBytes)) chosen.push(s);
    const dataAt = fileAt + 10;
    chosen.forEach((s, i) => {
      const next = chosen[i + 1];
      const end = next?.logical ?? data.byteLength;
      if (end === s.logical) return;
      const lastByte = Math.ceil((next?.bit ?? endBit) / 8);
      segments.push({
        logical: from + s.logical,
        length: end - s.logical,
        data: dataAt + (s.bit >> 3),
        dataLength: lastByte - (s.bit >> 3),
        bit: s.bit & 7,
        crc32: crc32(data.subarray(s.logical, end)),
        flags: next ? 0 : 1,
        window: data.slice(Math.max(0, s.logical - 32 * 1024), s.logical),
      });
    });
    members.push(member);
    fileAt += member.byteLength;
  }
  const original = concat(...members);
  return { original, fields: fieldsOf("tar.gz", original, files, { logicalSize: tar.byteLength, dataSize: original.byteLength, entries: tarEntries(files), segments }) };
}

/** A pack with segments of `segmentBytes`, and segments of their own for entries at least as long. */
export function packed(files: TarFile[], original: Uint8Array, segmentBytes = 1024 * 1024): IndexedArchive {
  const entries: EntryFields[] = [];
  const segments: SegmentFields[] = [];
  const parts: Uint8Array[] = [Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255)];
  let dataAt = 10;
  let logical = 0;
  let pending: Uint8Array[] = [];
  const flush = () => {
    const data = concat(...pending);
    pending = [];
    for (let at = 0; at < data.byteLength; at += segmentBytes) {
      const part = data.subarray(at, at + segmentBytes);
      const stored = deflateRawSync(part, { finishFlush: 2 });
      segments.push({ logical, length: part.byteLength, data: dataAt, dataLength: stored.byteLength, bit: 0, flags: 0, crc32: crc32(part), window: new Uint8Array(0) });
      parts.push(new Uint8Array(stored));
      dataAt += stored.byteLength;
      logical += part.byteLength;
    }
  };
  for (const { name, data = new Uint8Array(0) } of files) {
    const alone = data.byteLength >= segmentBytes;
    if (alone) flush();
    entries.push({ path: name, offset: logical + pending.reduce((n, p) => n + p.byteLength, 0), size: data.byteLength, crc32: crc32(data) });
    pending.push(data);
    if (alone) flush();
  }
  flush();
  const all = concat(...files.map((f) => f.data ?? new Uint8Array(0)));
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(all), 0);
  trailer.writeUInt32LE(all.byteLength, 4);
  const pack = concat(...parts, Uint8Array.of(3, 0), trailer);
  return { original, pack, fields: fieldsOf("pack", original, files, { logicalSize: logical, dataSize: pack.byteLength, entries: sortedByPath(entries), segments }) };
}
