import type { FileStorage } from "../asset/repository";
import { encodeIndex, indexFits } from "./index-format";
import { directoryTable, holdDirectory, MAX_DIRECTORY, MEMORY_TABLE_LIMIT, surveyDirectory, type ArchiveSource } from "./reader";
import { tableBytes } from "./table";
import { locateDirectory, type DirectoryRefusal } from "./zip/directory";

export interface DirectorySpan {
  offset: number;
  size: number;
}

export interface ContainerLimits {
  maxEntries: number;
  maxDirectoryBytes: number;
}

export const CONTAINER_LIMITS: ContainerLimits = { maxEntries: 100_000, maxDirectoryBytes: 20 * 1024 * 1024 };

const SLICE_BYTES = 64 * 1024;

export type ContainerOutcome =
  | { ok: true; index: string; directory: DirectorySpan; rootPrefix: string }
  | { ok: true; skipped: "small" | "too-large"; directory: DirectorySpan; rootPrefix: string }
  | { ok: false; reason: DirectoryRefusal };

export async function buildContainerIndex(
  storage: FileStorage,
  source: ArchiveSource,
  target: string | ((rootPrefix: string) => string),
  limits: ContainerLimits = CONTAINER_LIMITS,
): Promise<ContainerOutcome> {
  const located = await locateDirectory(storage, source.key, source.size);
  if (!located.ok) return located;
  if (located.directory.size > MAX_DIRECTORY) return { ok: false, reason: "too-large" };
  const indexable = located.directory.size <= limits.maxDirectoryBytes;
  const directory = indexable ? await holdDirectory(storage, source.key, located.directory) : located.directory;
  if (!directory) return { ok: false, reason: "missing" };
  const span: DirectorySpan = { offset: directory.offset, size: directory.size };

  const surveyed = await surveyDirectory(storage, source, directory);
  if (!surveyed.ok) return surveyed;
  const { plan, count } = surveyed;
  const { rootPrefix } = plan.rules;
  if (located.directory.bytesFromTail) return { ok: true, skipped: "small", directory: span, rootPrefix };
  if (!indexable || count > limits.maxEntries || tableBytes(plan) > MEMORY_TABLE_LIMIT) {
    return { ok: true, skipped: "too-large", directory: span, rootPrefix };
  }

  const read = await directoryTable(storage, source, directory, surveyed);
  if (!read.ok) return read;
  if (!indexFits(read.table, rootPrefix)) return { ok: true, skipped: "too-large", directory: span, rootPrefix };
  const bytes = encodeIndex({ ...read, directory, sourceSize: source.size });
  if (!bytes) throw new Error(`container index for ${source.key}: the etag or root prefix does not fit the index header`);
  const index = typeof target === "string" ? target : target(rootPrefix);
  await storage.put(index, inSlices(bytes), "application/octet-stream", bytes.byteLength);
  return { ok: true, index, directory: span, rootPrefix };
}

/** A stream over the bytes themselves, where a Blob would copy an index of up to tens of MiB first. */
function inSlices(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(at, (at += SLICE_BYTES)));
    },
  });
}
