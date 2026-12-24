import { TookTooLong } from "../../../adapters/container/launcher";
import { legacyThumbKey, versionThumbKey } from "../../../core/asset/usecase/shared";
import { retryDelaySeconds } from "../../../core/extraction/backoff";
import type { QueueMessage } from "../../../core/queue/port";
import { imageDimensions } from "../../../core/thumbnail/dimensions";
import type { GeneratedThumbnail } from "../../../core/thumbnail/generator";
import type { ThumbnailMessage } from "../../../core/thumbnail/queue";
import { THUMBNAIL_CONTENT_TYPE, thumbnailFilename } from "../../../core/thumbnail/sizes";
import type { Deps } from "../../../core/types";
import type { ThumbnailThread } from "./generator";

/** The encoded image is held in memory, next to its pixels. */
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

/** An image that takes this long twice is slow by itself, and others wait for it. */
const MAX_SLOW_ATTEMPTS = 2;

export type ThumbnailWork = {
  deps: Pick<Deps, "storage" | "containers">;
  thread: ThumbnailThread;
  /** 0 leaves every image to a container. */
  maxPixels: number;
};

/**
 * Handles one image here, or in a container when this process does not take it.
 * An image that neither can handle is given up at once, because another attempt
 * would end the same way.
 */
export async function handleThumbnail(message: QueueMessage<ThumbnailMessage>, work: ThumbnailWork): Promise<void> {
  const { assetId, versionId, sourceKey, contentType } = message.body;
  const { containers } = work.deps;
  try {
    const refusal = await generateHere(message.body, work);
    if (refusal !== null && containers.thumbnailGeneratorAvailable) {
      await containers.generateThumbnails({ assetId, versionId, sourceKey, contentType });
    } else if (refusal !== null) {
      console.error(`No thumbnails for asset ${assetId}: ${refusal}`);
    }
    message.ack();
  } catch (e) {
    console.error(`Failed to generate thumbnails for asset ${assetId} (attempt ${message.attempts}):`, e);
    if (e instanceof TookTooLong && message.attempts >= MAX_SLOW_ATTEMPTS) return message.ack();
    message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  }
}

/** Null when nothing is left to do, or why this process cannot make the thumbnails. */
async function generateHere(message: ThumbnailMessage, { deps, thread, maxPixels }: ThumbnailWork): Promise<string | null> {
  if (maxPixels === 0) return "images are left to a container";
  const file = await deps.storage.get(message.sourceKey);
  if (!file) {
    console.log(`No thumbnails for asset ${message.assetId}: the image no longer exists`);
    return null;
  }
  if (file.size > MAX_SOURCE_BYTES) {
    await file.body.cancel();
    return `the file is larger than ${MAX_SOURCE_BYTES} bytes`;
  }
  const source = await new Response(file.body).arrayBuffer();
  // Read before decoding: a file of a few kilobytes can declare gigabytes of pixels.
  const size = imageDimensions(source);
  if (!size) return "its dimensions cannot be read";
  if (size.width * size.height > maxPixels) return `${size.width} x ${size.height} is more than ${maxPixels} pixels`;

  const result = await thread.generate({ source, contentType: message.contentType, maxPixels });
  if ("failure" in result) return `the image cannot be decoded: ${result.failure}`;
  await Promise.all(result.thumbnails.map((thumbnail) => store(message, thumbnail, deps)));
  return null;
}

async function store({ assetId, versionId }: ThumbnailMessage, { size, data }: GeneratedThumbnail, { storage }: ThumbnailWork["deps"]): Promise<void> {
  const filename = thumbnailFilename(size);
  const key = versionId ? versionThumbKey(assetId, versionId, filename) : legacyThumbKey(assetId, filename);
  await storage.put(key, new Blob([data]).stream(), THUMBNAIL_CONTENT_TYPE, data.byteLength);
}
