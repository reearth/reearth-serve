import type { ThumbnailSize } from "./sizes";

/** The version, or the asset itself for a first upload, which has no version row. */
export interface ThumbnailTarget {
  assetId: string;
  versionId?: string;
}

export interface ThumbnailMarker {
  generatedAt: number;
  /** Ascending, only those that were written. */
  sizes: ThumbnailSize[];
}

export interface ThumbnailRows {
  /**
   * Writes the marker into the row's system metadata and nothing else. False
   * when the row is gone: it is never recreated.
   */
  record(target: ThumbnailTarget, marker: ThumbnailMarker): Promise<boolean>;
}

/** What this runtime can generate with. */
export interface ThumbnailGenerators {
  /** The in-process codecs and the most they may be given, or null where they cannot be loaded. */
  inline: InlineLimits | null;
  container: boolean;
}

export interface InlineLimits {
  maxBytes: number;
  maxPixels: number;
}

/**
 * Decode memory follows pixels, not file size: RGBA is 4 bytes per pixel and
 * the pipeline holds about three copies (decoder WASM heap, `ImageData`, resize
 * WASM heap), next to the source. 6 MP peaks near 72 MiB of pixels plus at most
 * 20 MiB of source, under the 128 MiB isolate cap; a 12 MP phone photo does not.
 */
export const ISOLATE_INLINE_LIMITS: InlineLimits = { maxBytes: 20 * 1024 * 1024, maxPixels: 6_000_000 };

/** Generation that would fail the same way again, so it is not retried. */
export class PermanentThumbnailFailure extends Error {
  override name = "PermanentThumbnailFailure";
}
