import type { FileStorage } from "../../asset/repository";
import type { Built } from "../cache";
import { gunzippedContent, tarContent } from "../content";
import { inflate, Undecodable } from "../inflate";
import { ObjectBytes } from "../object-bytes";
import { memoryView } from "../views";
import { readGzipHeader } from "./gzip";
import { createTarParser, type TarLimits, type TarOutcome } from "./parser";
import { createTarTable } from "./table";

const MIB = 1024 * 1024;
const PIECE = 64 * 1024;
/** How much more than twice what it decodes to a tar.gz may hold. Empty deflate blocks cost time and give nothing. */
const MAX_WASTE = 8 * MIB;

export interface ScanLimits extends TarLimits {
  maxGzipBytes: number;
  /** Every read of a tar.gz without an index decodes it from its start, so this bounds the work of one read. */
  maxDecodedBytes: number;
  maxTableBytes: number;
}

export const SCAN_LIMITS: ScanLimits = { maxBytes: 128 * MIB, maxGzipBytes: 32 * MIB, maxDecodedBytes: 64 * MIB, maxEntries: 100_000, maxTableBytes: 32 * MIB };

export interface ScanSource {
  key: string;
  size: number;
  filename: string;
  format: "tar" | "tar.gz";
}

/**
 * Lists a tar or tar.gz without an index, in one pass over all of it that holds
 * no more than the table. An archive past the limits waits for its index.
 */
export async function scanTar(storage: FileStorage, source: ScanSource, limits: ScanLimits = SCAN_LIMITS): Promise<Built> {
  const gzip = source.format === "tar.gz";
  if (source.size > (gzip ? limits.maxGzipBytes : limits.maxBytes)) return { ok: false, reason: "too-large" };
  if (source.size === 0) return { ok: false, reason: "corrupt" };
  const head = await storage.head(source.key);
  if (!head) return { ok: false, reason: "missing" };
  if (head.contentEncoding) return { ok: false, reason: "encoded-original" };
  const object = { storage, key: source.key, size: source.size, etag: head.etag };
  const opened = await ObjectBytes.open(object, 0, source.size);
  if (!opened.ok) return { ok: false, reason: "missing" };

  const table = createTarTable(limits.maxTableBytes);
  let tableFull = false;
  const parser = createTarParser(gzip ? { ...limits, maxBytes: limits.maxDecodedBytes } : limits, (entry) => {
    if (!tableFull) tableFull = !table.add(entry);
  });
  const push = (chunk: Uint8Array) => parser.push(chunk) && !tableFull;
  let read: TarOutcome;
  try {
    read = gzip ? await scanGzip(opened.bytes, push, parser.end) : await scanPlain(opened.bytes, push, parser.end);
  } catch (e) {
    if (e instanceof Wasteful) return { ok: false, reason: "too-large" };
    if (e instanceof Undecodable) return { ok: false, reason: "corrupt" };
    throw e;
  } finally {
    opened.bytes.cancel();
  }
  if (tableFull) return { ok: false, reason: "too-large" };
  if (!read.ok) return read;

  const { table: entries, rootPrefix, bytes } = table.build(source.filename);
  const content = gzip ? gunzippedContent(object) : tarContent(object);
  return { ok: true, view: memoryView(entries, read.entries, rootPrefix, { offset: read.bytes, etag: head.etag }, content), bytes };
}

class Wasteful extends Undecodable {}

async function scanPlain(bytes: ObjectBytes, push: (chunk: Uint8Array) => boolean, end: () => TarOutcome): Promise<TarOutcome> {
  for (let chunk = await bytes.next(PIECE); chunk && push(chunk); ) chunk = await bytes.next(PIECE);
  return end();
}

/**
 * Go reads the members of a gzip file as one stream and platform decoders
 * differ on them. A tar that ends inside the first member reads the same way
 * everywhere, so one without its end marker is refused, as is one whose length
 * is not that of its last member.
 */
async function scanGzip(bytes: ObjectBytes, push: (chunk: Uint8Array) => boolean, end: () => TarOutcome): Promise<TarOutcome> {
  const header = readGzipHeader();
  const trailer = new Uint8Array(4);
  let consumed = 0;
  let decoded = 0;
  const input = async function* () {
    for (let piece = await bytes.next(PIECE); piece; piece = await bytes.next(PIECE)) {
      if (!header.push(piece)) throw new Undecodable("the gzip header is not one that every decoder accepts");
      consumed += piece.byteLength;
      if (consumed > 2 * decoded + MAX_WASTE) throw new Wasteful("the gzip data holds too little for its size");
      keepLast(trailer, piece);
      yield piece;
    }
  };
  for await (const chunk of inflate(input(), { format: "gzip", toEnd: true })) {
    decoded += chunk.byteLength;
    if (!push(chunk)) return end();
  }
  const read = end();
  if (!read.ok) return read;
  const single = new DataView(trailer.buffer).getUint32(0, true) === read.bytes;
  return read.closed && single ? read : { ok: false, reason: "ambiguous" };
}

function keepLast(last: Uint8Array, piece: Uint8Array): void {
  if (piece.byteLength < last.byteLength) last.copyWithin(0, piece.byteLength);
  last.set(piece.subarray(-last.byteLength), last.byteLength - Math.min(last.byteLength, piece.byteLength));
}
