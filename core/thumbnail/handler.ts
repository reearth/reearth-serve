import type { ThumbnailMessage } from "./queue";
import { generateThumbnails } from "./generator";
import { retryDelaySeconds } from "../extraction/backoff";
import { imageDimensions } from "./dimensions";
import { hasTooManyScans, MAX_JPEG_SCANS } from "./scans";
import { legacyThumbKey, versionThumbKey } from "../asset/usecase/shared";
import { thumbnailFilename, THUMBNAIL_CONTENT_TYPE } from "./sizes";
import type { Deps } from "../types";
import type { QueueMessage } from "../queue/port";

// Up to here jSquash decodes inside the Worker; anything larger goes to the
// libvips container. The limit bounds the decode time: a PNG can hold a
// thousand times its size in compressed data that the decoder goes through.
const WORKER_INLINE_MAX_BYTES = 4 * 1024 * 1024;

// Decode memory scales with pixels, not file size: RGBA is 4 bytes per pixel
// and the pipeline holds about three copies (decoder WASM heap, JS ImageData,
// resize WASM heap), next to the source buffer. 6 MP peaks near
// 72 MiB of pixels plus the source, under the 128 MiB isolate cap. A 12 MP
// phone photo (~150 MiB peak) goes to the container instead. Runtimes without
// a thumbnail container (Node, which has no isolate cap) skip this limit.
const WORKER_INLINE_MAX_PIXELS = 6_000_000;

export async function handleThumbnailQueue(
  messages: QueueMessage<ThumbnailMessage>[],
  deps: Deps,
): Promise<void> {
  for (const message of messages) {
    try {
      await processMessage(message.body, deps);
      message.ack();
    } catch (e) {
      console.error(`Failed to generate thumbnail for ${message.body.assetId}:`, e);
      // The container may be starting or being replaced by a deploy, so an
      // immediate retry would use up the attempts within seconds.
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

async function processMessage(msg: ThumbnailMessage, deps: Deps): Promise<void> {
  if (msg.size <= WORKER_INLINE_MAX_BYTES) {
    const source = await deps.storage.get(msg.sourceKey);
    if (!source) {
      // The source vanished between enqueue and execution. Nothing useful to
      // do — ack via the outer try/catch by throwing so the message retries
      // a couple of times before going to DLQ.
      throw new Error(`Source object not found: ${msg.sourceKey}`);
    }
    // A presigned upload URL can replace the object after the upload.
    if (source.size > WORKER_INLINE_MAX_BYTES) {
      await source.body.cancel().catch(() => {});
      return generateInContainer(msg, deps);
    }
    const buffer = await new Response(source.body).arrayBuffer();
    if (hasTooManyScans(buffer)) {
      // Not for the container either: it has the same limit and refuses it too.
      console.warn(`No thumbnails for ${msg.versionId ? `${msg.assetId}/${msg.versionId}` : msg.assetId}: the JPEG has more than ${MAX_JPEG_SCANS} scans`);
      return;
    }
    const dims = imageDimensions(buffer);
    const pixels = dims ? dims.width * dims.height : 0;
    const fitsInline = pixels > 0 && pixels <= WORKER_INLINE_MAX_PIXELS;
    if (fitsInline || !deps.containers.thumbnailGeneratorAvailable) {
      await generateInWorker(msg, buffer, deps);
      return;
    }
  }
  await generateInContainer(msg, deps);
}

async function generateInContainer(msg: ThumbnailMessage, deps: Deps): Promise<void> {
  await deps.containers.generateThumbnails({
    assetId: msg.assetId,
    versionId: msg.versionId,
    sourceKey: msg.sourceKey,
    contentType: msg.contentType,
  });
}

async function generateInWorker(msg: ThumbnailMessage, buffer: ArrayBuffer, deps: Deps): Promise<void> {
  const thumbs = await generateThumbnails(buffer, msg.contentType);
  await Promise.all(
    thumbs.map((thumb) => {
      const filename = thumbnailFilename(thumb.size);
      const key = msg.versionId
        ? versionThumbKey(msg.assetId, msg.versionId, filename)
        : legacyThumbKey(msg.assetId, filename);
      return deps.storage.put(
        key,
        new Response(thumb.data).body as ReadableStream<Uint8Array>,
        THUMBNAIL_CONTENT_TYPE,
        thumb.data.byteLength,
      );
    }),
  );
}
