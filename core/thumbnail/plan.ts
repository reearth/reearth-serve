import type { AssetMetadata, AssetVersion } from "../asset/model";
import { imageHeader, type ImageHeader } from "./header";
import type { ThumbnailGenerators } from "./port";
import { hasTooManyScans, MAX_JPEG_SCANS } from "./scans";
import { isThumbnailableContentType } from "./sizes";

export type ThumbnailSource = Pick<AssetMetadata | AssetVersion, "type" | "contentType" | "contentEncoding" | "size">;

export type InlineFormat = Exclude<ImageHeader["format"], "gif">;

export type Plan =
  | { engine: "inline"; format: InlineFormat }
  | { engine: "container" }
  /** The bytes decide between the engines and have not been read yet. */
  | { engine: "undecided" }
  | Refusal;

export interface Refusal {
  engine: null;
  /** `unsupported`: this file never gets thumbnails. `unavailable`: this runtime cannot make them. */
  refusal: "unsupported" | "unavailable";
  message: string;
}

// The container holds the whole source in memory and spills the decoded pixels
// to its disk. 256 MiB is within its 4 GiB even while the read buffer doubles.
// 16383 x 16383 is the largest canvas WebP allows; at 4 bytes per pixel it
// spills 1 GiB. container/thumbnail/source enforces both again on the real bytes.
export const CONTAINER_MAX_BYTES = 256 * 1024 * 1024;
export const CONTAINER_MAX_PIXELS = 16383 * 16383;

type Decided = Exclude<Plan, { engine: "undecided" }>;

/** Omit the header while it has not been read; null means that it cannot be. */
export function planThumbnails(source: ThumbnailSource, generators: ThumbnailGenerators, header: ImageHeader | null): Decided;
export function planThumbnails(source: ThumbnailSource, generators: ThumbnailGenerators): Exclude<Plan, { engine: "inline" }>;
export function planThumbnails(
  source: ThumbnailSource,
  { inline, container }: ThumbnailGenerators,
  header?: ImageHeader | null,
): Plan {
  if (source.type === "archive") return unsupported("An archive gets no thumbnails");
  if (!isThumbnailableContentType(source.contentType)) {
    return unsupported(`Files of type ${source.contentType} get no thumbnails`);
  }
  if (source.contentEncoding && source.contentEncoding !== "identity") {
    return unsupported(`An image stored with Content-Encoding ${source.contentEncoding} gets no thumbnails`);
  }
  if (source.size > CONTAINER_MAX_BYTES) {
    return unsupported(`The image is over the ${CONTAINER_MAX_BYTES / 1024 / 1024} MiB thumbnail limit`);
  }
  const pixels = header ? header.width * header.height : 0;
  if (pixels > CONTAINER_MAX_PIXELS) return unsupported(`The image is over the ${CONTAINER_MAX_PIXELS} pixel thumbnail limit`);
  if (!inline && !container) return unavailable("Thumbnail generation is not available on this server");

  const beyond = beyondInline(source, inline, header);
  if (beyond) return container ? { engine: "container" } : unavailable(`This server cannot generate thumbnails for ${beyond}`);
  if (!header || header.format === "gif") return { engine: "undecided" };
  return { engine: "inline", format: header.format };
}

/**
 * Decides from the first bytes of a source. A JPEG with too many scans is
 * refused whatever its header says: the container would refuse it as well, but
 * only after it has started.
 */
export function planByBytes(source: ThumbnailSource, generators: ThumbnailGenerators, start: ArrayBuffer): Plan {
  if (hasTooManyScans(start)) return unsupported(`A JPEG with more than ${MAX_JPEG_SCANS} scans gets no thumbnails`);
  const header = imageHeader(start);
  // A header that is not in the first bytes of a larger file may still follow.
  return header || source.size <= start.byteLength
    ? planThumbnails(source, generators, header)
    : planThumbnails(source, generators);
}

function beyondInline(
  source: ThumbnailSource,
  inline: ThumbnailGenerators["inline"],
  header: ImageHeader | null | undefined,
): string | null {
  if (!inline) return "this image";
  if (header?.format === "gif" || (!header && isGif(source.contentType))) return "a GIF";
  if (source.size > inline.maxBytes) return `an image over ${inline.maxBytes} bytes`;
  if (header === undefined) return null;
  if (header === null) return "an image whose dimensions cannot be read";
  if (!header.boundedBySize) return "a lossless, transparent or animated WebP";
  if (header.width * header.height > inline.maxPixels) return `an image over ${inline.maxPixels} pixels`;
  return null;
}

function isGif(contentType: string): boolean {
  return contentType.split(";")[0].trim().toLowerCase() === "image/gif";
}

const unsupported = (message: string): Refusal => ({ engine: null, refusal: "unsupported", message });
const unavailable = (message: string): Refusal => ({ engine: null, refusal: "unavailable", message });

if (import.meta.vitest) {
  const { test, expect, describe } = import.meta.vitest;

  const inline = { maxBytes: 1000, maxPixels: 100 };
  const both = { inline, container: true };
  const inlineOnly = { inline, container: false };
  const none = { inline: null, container: false };
  const source = (over: Partial<ThumbnailSource> = {}): ThumbnailSource => ({ contentType: "image/png", size: 10, ...over });
  const header = (over: Partial<ImageHeader> = {}): ImageHeader => ({ format: "png", width: 10, height: 10, boundedBySize: true, ...over });
  const refusal = (plan: Plan) => (plan.engine === null ? plan.refusal : plan.engine);

  describe("planThumbnails", () => {
    test("a small still image is decoded in process, by the format of its bytes", () => {
      expect(planThumbnails(source(), both, header({ format: "webp" }))).toEqual({ engine: "inline", format: "webp" });
    });

    const plan = (src: ThumbnailSource, generators: ThumbnailGenerators, head: ImageHeader | null | undefined) =>
      head === undefined ? planThumbnails(src, generators) : planThumbnails(src, generators, head);

    test.each([
      ["GIF by type, unread", source({ contentType: "image/GIF; x=1" }), undefined],
      ["GIF by bytes", source(), header({ format: "gif" })],
      ["a WebP whose size does not bound its memory", source({ contentType: "image/webp" }), header({ format: "webp", boundedBySize: false })],
      ["too many bytes", source({ size: 1001 }), undefined],
      ["too many pixels", source(), header({ width: 11 })],
      ["unreadable header", source(), null],
    ] as const)("%s goes to the container, or is unavailable without one", (_, src, head) => {
      expect(plan(src, both, head)).toEqual({ engine: "container" });
      expect(refusal(plan(src, inlineOnly, head))).toBe("unavailable");
    });

    test.each([
      ["an archive", source({ type: "archive" }), undefined],
      ["a type without thumbnails", source({ contentType: "text/plain" }), undefined],
      ["a gzip-stored image", source({ contentEncoding: "gzip" }), undefined],
      ["more bytes than any generator takes", source({ size: CONTAINER_MAX_BYTES + 1 }), undefined],
      ["more pixels than any generator takes", source(), header({ width: 65535, height: 65535 })],
    ] as const)("%s is unsupported everywhere", (_, src, head) => {
      for (const generators of [both, inlineOnly, none]) expect(refusal(plan(src, generators, head))).toBe("unsupported");
    });

    test("the limits themselves are allowed, and so is an identity encoding", () => {
      expect(planThumbnails(source({ size: 1000, contentEncoding: "identity" }), both, header())).toMatchObject({ engine: "inline" });
      expect(planThumbnails(source({ size: CONTAINER_MAX_BYTES }), both)).toEqual({ engine: "container" });
      expect(planThumbnails(source(), both, header({ width: 16383, height: 16383 }))).toEqual({ engine: "container" });
    });

    test("an unread image is undecided, unless nothing here could generate it", () => {
      expect(refusal(planThumbnails(source(), both))).toBe("undecided");
      expect(refusal(planThumbnails(source(), none))).toBe("unavailable");
    });
  });
}
