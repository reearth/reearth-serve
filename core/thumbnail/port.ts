import type { ThumbnailSize } from "./sizes";

/** The version, or the asset itself for the original upload, whether or not it has a version 0 ID (ADR-005). */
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
   * when the row, or the original upload on it, is gone: it is never recreated.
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
 * What fits next to the API in a 128 MiB isolate, measured with random pixels.
 * WASM memory does not shrink, so the resizer and encoder keep their largest
 * size. At 1400 x 748 they hold 75 MiB, a decoder adds up to 16 MiB, and the
 * source and its pixels 8 MiB. At 2 MP the total passes 128 MiB.
 */
export const ISOLATE_INLINE_LIMITS: InlineLimits = { maxBytes: 4 * 1024 * 1024, maxPixels: 1024 * 1024 };

/** Generation that ran out of time. Trying again helps only when the machine was busy, and holds up everyone else meanwhile. */
export class ThumbnailTimeout extends Error {
  override name = "ThumbnailTimeout";
}

/** Generation that would fail the same way again, so it is not retried. */
export class PermanentThumbnailFailure extends Error {
  override name = "PermanentThumbnailFailure";
}
