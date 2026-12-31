import { isCompressiblePath } from "@reearth/compressible";
import { openArchive, toArchivePath, type ArchiveCache, type ArchiveDeps, type ArchiveOpenFailure, type ArchivePath, type ArchiveSource } from "../archive";
import type { ArchiveSettings } from "../asset/archive-settings";
import { entryKey, originalReplaced, servedLayouts, type Layout, type ServedLayouts } from "../asset/layout";
import type { AssetMetadata, AssetVersion, StoredFile } from "../asset/model";
import type { FileStorage } from "../asset/repository";
import { ifRangeHolds, representationEtag } from "./caching";
import { readStoredType, type StoredType } from "./media-type";
import { resolveRange, withLength, type RangeRequest } from "./stream";

export const INDEX_FILE = "index.html";
const NOT_FOUND_FILE = "404.html";

type Span = { offset: number; length: number };

export type Asked = { range: RangeRequest | null; ifRange: string | undefined };

/** The decompressed size of a gzip-stored file. A file extracted before that size was stored has none. */
type OriginalSize = number | "unknown";

export interface Located {
  /** Where the bytes are: a stored upload, an archive read in place, an archive's extracted objects, or a bucket's upstream store. */
  from: "file" | "archive-entry" | "extracted-entry" | "upstream";
  file: StoredFile;
  mediaType: StoredType;
  contentEncoding?: string;
  displayName: string;
  originalSize: OriginalSize;
  /** The verified SHA-256 of these stored bytes (ADR-017 §2): only on the original, never on an entry. */
  sha256?: string;
  rangeRead?: (range: Span) => Promise<StoredFile | null>;
}

export type Refused = { refused: 501 | 502; error: string };

export type Lookup = Located | Refused | null;

export function isRefused(lookup: Lookup): lookup is Refused {
  return lookup !== null && "refused" in lookup;
}

export interface FileSource extends ServedLayouts {
  storage: FileStorage;
  archives: ArchiveCache;
}

export function fileSource(
  deps: { storage: FileStorage; archives: ArchiveCache; archiveSettings: ArchiveSettings },
  asset: AssetMetadata,
  version: AssetVersion | null,
): FileSource {
  const { storage, archives, archiveSettings } = deps;
  return { storage, archives, ...servedLayouts(asset, version, archiveSettings) };
}

/**
 * Map a request path onto the bytes to serve.
 *
 * - Empty path or trailing slash → the directory's `index.html` (archives) or
 *   the uploaded file itself (single-file assets).
 * - The archive's own filename → the archive.
 * - Anything else on an archive → the extracted entry at that path once
 *   extraction finished, and before that the same entry read in place from
 *   the original (ADR-018). While an archive that is not a zip cannot be read
 *   in place, what the extraction has stored so far answers. A setting makes the original answer for
 *   an entry that the finished extraction left out as well.
 * - Anything else on a single-file asset → the uploaded file. The path after
 *   the ID has never been checked for single-file assets, and links in the
 *   wild depend on that.
 */
export async function locate(src: FileSource, filePath: string, asked: Asked): Promise<Lookup> {
  const wantsDirectory = filePath === "" || filePath.endsWith("/");
  const entryPath = wantsDirectory ? `${filePath}${INDEX_FILE}` : filePath;
  let wantsEntry = false;
  for (const layout of src.layouts) {
    if (!layout.archive || (!wantsDirectory && filePath === layout.filename)) {
      const found = await locateMain(src.storage, layout, asked);
      if (found) return found;
      continue;
    }
    wantsEntry = true;
    const found = src.inPlace ? null : await locateExtracted(src.storage, layout, entryPath, asked);
    if (found) return found;
  }
  const original = src.inPlace ?? src.missed;
  const path = toArchivePath(entryPath);
  if (!wantsEntry || !original || !path) return null;
  const found = await readOriginal(src, original, path, asked);
  if (found !== "unreadable") return found;
  return waitsForIndex(src) ? locateExtracted(src.storage, src.layouts[0], entryPath, asked) : null;
}

/** A zip needs no index, so one that cannot be read in place stays unread. Any other format may still get its index. */
function waitsForIndex({ inPlace }: FileSource): boolean {
  return inPlace?.format !== undefined;
}

/**
 * The object at `key`, in part where `range` can be resolved before the read
 * and `goesInPart` agrees on the object found, else whole. `size` is only what
 * a row says, so compare the part with the size of the object before you send it.
 */
async function readObject(
  storage: FileStorage, key: string, range: RangeRequest | null, size: number, goesInPart: (file: StoredFile) => boolean,
): Promise<StoredFile | null> {
  const part = resolveRange(range, size);
  if (part.kind !== "part" || !Number.isSafeInteger(part.offset + part.length)) return storage.get(key);
  // R2 throws for a range that starts at or past the end. The whole object then tells its size.
  const file = await storage.get(key, { offset: part.offset, length: part.length }).catch(() => "failed" as const);
  if (file === null) return null;
  if (file === "failed") return storage.get(key);
  if (file.range && goesInPart(file)) {
    const { offset, length, totalSize } = file.range;
    // `R2FileStorage` repeats the length it was asked for, even where the object ends sooner.
    return { ...file, range: { offset, length: Math.min(length, totalSize - offset), totalSize } };
  }
  await file.body.cancel().catch(() => {});
  return storage.get(key);
}

function allowsPart({ ifRange }: Asked, etag: string | undefined): boolean {
  return ifRangeHolds(ifRange, representationEtag(etag, { transformed: false }));
}

/** The uploaded object itself, whatever the asset's type. */
export async function locateMain(storage: FileStorage, layout: Layout, asked: Asked): Promise<Located | null> {
  const key = layout.originalKey;
  const tagged = (file: StoredFile) => (layout.etag ? { ...file, etag: layout.etag } : file);
  const expectedEtag = layout.etag ?? layout.completedEtag;
  const inPart = layout.contentEncoding !== "gzip" && (expectedEtag === undefined || allowsPart(asked, expectedEtag));
  const file = await readObject(storage, key, inPart ? asked.range : null, layout.size, ({ etag }) => allowsPart(asked, layout.etag ?? etag));
  if (!file) return null;
  const replaced = originalReplaced(layout, file.etag);
  return {
    from: "file",
    file: tagged(file),
    mediaType: readStoredType(layout.contentType),
    contentEncoding: layout.contentEncoding,
    displayName: layout.filename,
    originalSize: declaredSize(layout.originalSize, file.size),
    sha256: layout.integrity === "verified" && !replaced ? layout.sha256 : undefined,
    rangeRead: async (range) => {
      const part = await storage.get(key, range);
      return part && tagged(part);
    },
  };
}

/** Deflate, which gzip uses, cannot make data smaller than this. */
const MAX_GZIP_RATIO = 1032;

/** The uploader declares this size, so it may be anything. One that `stored` bytes of gzip cannot decode to is not used. */
function declaredSize(size: number | undefined, stored: number): OriginalSize {
  return size !== undefined && Number.isSafeInteger(size) && size > 0 && size <= stored * MAX_GZIP_RATIO ? size : "unknown";
}

async function locateExtracted(storage: FileStorage, layout: Layout, entryPath: string, asked: Asked): Promise<Located | null> {
  const key = entryKey(layout, entryPath);
  // The extraction stores most files with such a name as gzip, which is read from its start.
  const inPart = !isCompressiblePath(entryPath);
  const file = await readObject(storage, key, inPart ? asked.range : null, Infinity, ({ contentEncoding, etag }) => contentEncoding !== "gzip" && allowsPart(asked, etag));
  if (!file) return null;
  return {
    from: "extracted-entry",
    file,
    mediaType: readStoredType(file.contentType),
    contentEncoding: file.contentEncoding,
    displayName: displayName(entryPath),
    originalSize: declaredSize(file.originalSize, file.size),
    rangeRead: (range) => storage.get(key, range),
  };
}

const REFUSALS: Record<Exclude<ArchiveOpenFailure, "not-found" | "changed">, Refused> = {
  "unsupported-method": { refused: 501, error: "This archive entry uses a compression method Serve cannot decode" },
  encrypted: { refused: 501, error: "This archive entry is encrypted" },
  corrupt: { refused: 502, error: "The archive's entry does not match its central directory" },
};

/** An entry read from the original archive at `source` (ADR-018). */
export async function locateArchiveEntry(deps: ArchiveDeps, source: ArchiveSource, path: ArchivePath, asked: Asked): Promise<Lookup> {
  const found = await readOriginal(deps, source, path, asked);
  return found === "unreadable" ? null : found;
}

/** Said of every request for an archive that is gone, is no archive, or waits for its index. */
const QUIET = new Set<string>(["missing", "not-zip", "not-indexed"]);

async function readOriginal(
  deps: ArchiveDeps, source: ArchiveSource, path: ArchivePath, { range, ifRange }: Asked,
): Promise<Lookup | "unreadable"> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const opened = await openArchive(deps, source, attempt === 0 ? "entry" : "metadata");
    if (!opened.ok) {
      if (!QUIET.has(opened.reason)) console.warn(`files: ${source.key} is not readable in place (${opened.reason})`);
      return "unreadable";
    }
    const read = await opened.reader.open(path, { range, ifRange });
    const noBytes = read.ok ? read.originalSize === 0 : read.reason !== "changed";
    if (noBytes && attempt === 0 && source.replaceableUntil && Date.now() < source.replaceableUntil) continue;
    if (read.ok || read.reason === "unsatisfiable") {
      const length = read.file.range?.length ?? read.file.size;
      return {
        from: "archive-entry",
        file: read.ok ? { ...read.file, body: withLength(read.file.body, length) } : read.file,
        mediaType: readStoredType(read.file.contentType),
        contentEncoding: read.file.contentEncoding,
        displayName: displayName(path),
        originalSize: read.originalSize,
      };
    }
    if (read.reason === "not-found") return null;
    if (read.reason !== "changed") return REFUSALS[read.reason];
  }
  return { refused: 502, error: "The archive changed while it was being read" };
}

function displayName(path: string): string {
  return path.split("/").pop() || path;
}

export async function hasIndex(src: FileSource, path: string): Promise<boolean> {
  const name = `${path}/${INDEX_FILE}`;
  const extracted = async () => {
    for (const layout of src.layouts) {
      if (layout.archive && (await src.storage.head(entryKey(layout, name)))) return true;
    }
    return false;
  };
  if (!src.inPlace && (await extracted())) return true;
  const original = src.inPlace ?? src.missed;
  const archivePath = toArchivePath(name);
  if (!original || !archivePath) return false;
  const opened = await openArchive(src, original, "entry");
  if (opened.ok) return (await opened.reader.stat(archivePath)) !== null;
  return waitsForIndex(src) && extracted();
}

async function locateRootFile(src: FileSource, name: string, asked: Asked): Promise<Located | null> {
  const found = await locate({ ...src, layouts: src.layouts.filter((l) => l.archive) }, name, asked);
  return isRefused(found) ? null : found;
}

/**
 * Does this missing path name a file rather than a client-side route?
 *
 * A 200 HTML body in place of a missing `.js` chunk, `.json` manifest or
 * `.b3dm` tile is worse than the 404 it replaces: a bundler's dynamic import
 * fails with a syntax error and a 3D Tiles viewer tries to parse HTML as a tile.
 * SPA routes, by contrast, are extensionless (`/about`, `/map/harbor`) or end
 * in a slash. So the fallback is withheld from anything whose last segment ends
 * in a short, file-like extension.
 *
 * This is a refinement of ADR-013 C1, which described the fallback without it.
 * The `404.html` branch is unaffected: it answers *with* status 404, so it
 * cannot mislead a loader the way a 200 can.
 */
export function looksLikeAssetPath(filePath: string): boolean {
  return /\.[a-z0-9]{1,8}$/.test(filePath.toLowerCase());
}

/**
 * What an archive miss falls back to (ADR-013 C1), after the A1 lookup and the
 * directory-redirect probe have both missed.
 *
 * At most one extra lookup: `spa` is checked first and, when it is on and the
 * path is not file-shaped, `404.html` is never looked for. A hit costs nothing
 * new, since this runs only on a miss.
 */
export async function archiveFallback(
  src: FileSource,
  filePath: string,
  spa: boolean,
  asked: Asked,
): Promise<{ kind: "spa" | "notFound"; located: Located } | null> {
  if (!src.layouts.some((l) => l.archive)) return null;

  if (spa && !looksLikeAssetPath(filePath)) {
    const index = await locateRootFile(src, INDEX_FILE, asked);
    return index ? { kind: "spa", located: index } : null;
  }

  const page = await locateRootFile(src, NOT_FOUND_FILE, { range: null, ifRange: undefined });
  return page ? { kind: "notFound", located: page } : null;
}
