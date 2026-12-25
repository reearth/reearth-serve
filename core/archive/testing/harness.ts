import { createHash } from "node:crypto";
import type { RangeRequest } from "../../file/stream";
import type { FileStorage } from "../../asset/repository";
import { encodeIndexV2, type IndexedArchive, type IndexFields } from "./tar-index";
import { createArchiveCache, openArchive, toArchivePath, type ArchiveReader, type ArchiveSource } from "../index";

export interface StoredRead {
  key: string;
  offset: number;
  length: number;
  /** Bytes handed over so far. */
  given: number;
  canceled: boolean;
}

/** Storage that gives a body in pieces, one per read, and notes what was asked for, handed over and canceled. */
export function pacedStorage(options: { piece?: number; etags?: boolean } = {}) {
  const { piece = 16 * 1024, etags = true } = options;
  const objects = new Map<string, { bytes: Uint8Array; etag?: string; contentEncoding?: string }>();
  const reads: StoredRead[] = [];
  const get: FileStorage["get"] = async (key, range) => {
    const object = objects.get(key);
    if (!object) return null;
    const { bytes, etag, contentEncoding } = object;
    const offset = Math.min(range?.offset ?? 0, bytes.byteLength);
    const part = bytes.slice(offset, range && offset + range.length);
    const read: StoredRead = { key, offset, length: part.byteLength, given: 0, canceled: false };
    reads.push(read);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = part.slice(read.given, read.given + piece);
          read.given += next.byteLength;
          if (next.byteLength > 0) controller.enqueue(next);
          if (read.given === part.byteLength) controller.close();
        },
        cancel() {
          read.canceled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const size = bytes.byteLength;
    return {
      body, size, contentType: "application/octet-stream", contentEncoding, etag,
      ...(range && { range: { offset, length: part.byteLength, totalSize: size } }),
    };
  };
  const head: FileStorage["head"] = async (key) => {
    const object = objects.get(key);
    return object ? { size: object.bytes.byteLength, contentEncoding: object.contentEncoding, etag: object.etag } : null;
  };
  const put = async (key: string, bytes: Uint8Array, contentEncoding?: string) => {
    const etag = etags ? `"${createHash("md5").update(bytes).digest("hex")}"` : undefined;
    objects.set(key, { bytes: Uint8Array.from(bytes), etag, contentEncoding });
  };
  const remove: FileStorage["delete"] = async (key) => void objects.delete(key);
  // Nothing under test writes.
  const storage = { get, head, delete: remove } as FileStorage;
  return { storage, reads, put };
}

export interface Archived {
  original: Uint8Array;
  index?: Uint8Array;
  pack?: Uint8Array;
}

export async function stored(source: Pick<ArchiveSource, "filename" | "format">, archived: Archived, options: Parameters<typeof pacedStorage>[0] = {}) {
  const paced = pacedStorage(options);
  const full: ArchiveSource = {
    key: `assets/x/${source.filename}`,
    size: archived.original.byteLength,
    ...source,
    ...(archived.index && { index: "assets/x/_archive/container.v2" }),
    ...(archived.pack && { pack: "assets/x/_archive/pack.v1" }),
  };
  await paced.put(full.key, archived.original);
  if (archived.index) await paced.put(full.index!, archived.index);
  if (archived.pack) await paced.put(full.pack!, archived.pack);
  const archives = createArchiveCache();
  const deps = { storage: paced.storage, archives };
  const open = () => openArchive(deps, full);
  const reader = async (): Promise<ArchiveReader> => {
    const opened = await open();
    if (!opened.ok) throw new Error(`refused: ${opened.reason}`);
    return opened.reader;
  };
  return { ...paced, deps, source: full, open, reader };
}

/** An indexed archive in storage, its index bound to the original's etag. `change` edits the index's fields first. */
export async function storedIndexed(
  source: Pick<ArchiveSource, "filename" | "format">,
  { original, fields, pack }: IndexedArchive,
  change: (fields: IndexFields) => void = () => {},
  options: Parameters<typeof pacedStorage>[0] = {},
) {
  const edited = { ...fields, etag: createHash("md5").update(original).digest("hex"), entries: fields.entries.map((e) => ({ ...e })), segments: fields.segments.map((s) => ({ ...s })) };
  change(edited);
  return stored(source, { original, index: encodeIndexV2(edited), pack }, options);
}

export async function listing(reader: ArchiveReader) {
  const entries: { path: string; size: number; crc32: string }[] = [];
  let after: string | undefined;
  do {
    const page = await reader.list({ after, limit: 1000 });
    for (const { path, size, crc32 } of page.entries) entries.push({ path, size, crc32: crc32.toString(16).padStart(8, "0") });
    after = page.next;
  } while (after !== undefined);
  return entries;
}

export async function readEntry(reader: ArchiveReader, path: string, range?: RangeRequest) {
  const read = await reader.open(toArchivePath(path)!, { range });
  if (!read.ok) throw new Error(`${path}: ${read.reason}`);
  return { file: read.file, bytes: Buffer.from(await new Response(read.file.body).arrayBuffer()) };
}
