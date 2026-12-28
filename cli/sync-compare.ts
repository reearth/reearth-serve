import { existsSync, openAsBlob, readFileSync, statSync } from "node:fs";
import { GZIP_SIGNATURE_LENGTH, startsLikeGzip } from "../core/asset/compression";
import type { FileEntry } from "../shared/api";
import { md5File, sha256File } from "./hash";
import { crc32 } from "./zip";

/**
 * Whether the local file already holds the remote entry's bytes, so
 * `file sync` can skip it.
 *
 * In order of trust:
 *
 * 1. The ledger's SHA-256 (ADR-017), when the entry has one that is
 *    `verified` and the stored bytes are what the download writes — not
 *    `contentEncoding: gzip`, where the hash names the compressed bytes and
 *    the local file holds the decompressed ones. A size mismatch settles it
 *    without reading the file.
 * 2. `hash` (`md5:<hex>`): the store's ETag for a single file, which is not an
 *    MD5 after a multipart upload, or the extractor's MD5 for an archive entry.
 *    `crc32:<hex>` with a matching size, for a zip entry listed in place.
 * 3. Download the file if there is no comparable hash, even when sizes match.
 *
 * Rows stored before ADR-017 that the backfill has not hashed, and uploads
 * still `pending` verification, carry no usable SHA-256 and take 2 or 3.
 * Only hash the local file when a comparison needs it.
 */
export async function isUnchanged(entry: FileEntry, localPath: string): Promise<boolean> {
  if (!existsSync(localPath)) return false;
  // A single file's MD5 can describe the compressed bytes, while sync writes plain bytes.
  if (entry.contentEncoding === "gzip") {
    const file = await openAsBlob(localPath);
    if (startsLikeGzip(new Uint8Array(await file.slice(0, GZIP_SIGNATURE_LENGTH).arrayBuffer()))) return false;
  }
  const localSize = statSync(localPath).size;
  if (entry.sha256 && entry.integrity === "verified" && !entry.contentEncoding) {
    if (localSize !== entry.size) return false;
    return (await sha256File(localPath)) === entry.sha256;
  }
  if (entry.hash?.startsWith("md5:")) return (await md5File(localPath)) === entry.hash;
  if (entry.hash?.startsWith("crc32:")) return localSize === entry.size && crc32Of(localPath) === entry.hash;
  return false;
}

function crc32Of(path: string): string {
  return `crc32:${crc32(readFileSync(path)).toString(16).padStart(8, "0")}`;
}
