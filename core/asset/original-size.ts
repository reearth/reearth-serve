/**
 * The object metadata that holds an encoded file's decoded size. The archive
 * extractor writes the same name (`container/archive-extractor/r2.go`).
 */
export const ORIGINAL_SIZE = "original-size";

export function readOriginalSize(value: string | undefined): number | undefined {
  const size = value && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(size) ? size : undefined;
}
