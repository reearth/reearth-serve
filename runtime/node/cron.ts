import { handleScheduled } from "../../core/cleanup/handler";
import { retryDelaySeconds } from "../../core/extraction/backoff";
import { handleQueue } from "../../core/extraction/handler";
import type { ThumbnailMessage } from "../../core/thumbnail/queue";
import type { QueueMessage } from "../../core/queue/port";
import type { SqlJobQueue } from "../../adapters/sql/queue";
import type { NodeRuntime } from "./deps";

/** How many queued messages one tick may claim per queue. */
const BATCH_SIZE = 50;
/** Fewer, because the tick waits for each image and a claimed message is lost if the process dies. */
const THUMBNAIL_BATCH_SIZE = 10;

export type CronResult = {
  extraction: number;
  thumbnail: number;
  /** Rows removed from the `kv` table because their TTL had passed. */
  kvSwept: number;
  /** Set when a consumer could not run at all on this runtime. */
  skipped?: string[];
};

/**
 * One tick of everything Cloudflare drives with a cron trigger and queue
 * consumers: the cleanup/retrigger pass, then a drain of each outbox queue
 * through the very same consumer the Worker uses, then the kv sweep.
 *
 * Called from `POST /internal/cron`; there is no in-process timer, so the
 * operator decides the cadence (systemd timer, k8s CronJob, `while sleep`).
 */
export async function runCron(runtime: NodeRuntime): Promise<CronResult> {
  const { deps, extractionQueue, thumbnailQueue, kv } = runtime;
  const skipped: string[] = [];

  // Queued work can still run when Docker does not answer this once.
  await runtime.sweepContainers().catch((e: unknown) => console.error("Could not remove old containers:", e));
  await handleScheduled(deps);

  const extraction = await drain(extractionQueue, (messages) => handleQueue(messages, deps));

  let thumbnail = 0;
  const consumeThumbnails = (await loadThumbnailConsumer()) ?? (deps.containers.thumbnailGeneratorAvailable ? thumbnailInContainer : null);
  if (consumeThumbnails) {
    thumbnail = await drain(thumbnailQueue, (messages) => consumeThumbnails(messages, deps), THUMBNAIL_BATCH_SIZE);
  } else {
    skipped.push("thumbnail");
  }

  const kvSwept = await kv.sweepExpired();

  return { extraction, thumbnail, kvSwept, ...(skipped.length > 0 && { skipped }) };
}

async function drain<T>(
  queue: SqlJobQueue<T>,
  consume: (messages: QueueMessage<T>[]) => Promise<void>,
  batchSize = BATCH_SIZE,
): Promise<number> {
  const messages = await queue.receive(batchSize);
  if (messages.length === 0) return 0;
  try {
    await consume(messages);
  } finally {
    // Retries buffered by the consumer are written even if it threw, so a
    // partially-processed batch is not silently lost.
    await queue.flush();
  }
  return messages.length;
}

/** For a runtime that cannot load the codecs: every image goes to a container, small ones too. */
const thumbnailInContainer: ThumbnailConsumer = async (messages, deps) => {
  for (const message of messages) {
    const { assetId, versionId, sourceKey, contentType } = message.body;
    try {
      await deps.containers.generateThumbnails({ assetId, versionId, sourceKey, contentType });
      message.ack();
    } catch (e) {
      console.error(`Failed to generate thumbnails for ${assetId}:`, e);
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
};

type ThumbnailConsumer = (
  messages: QueueMessage<ThumbnailMessage>[],
  deps: NodeRuntime["deps"],
) => Promise<void>;

let thumbnailConsumer: ThumbnailConsumer | null | undefined;

/**
 * The thumbnail consumer is loaded lazily because it pulls in jSquash's `.wasm`
 * modules, which only a bundler (wrangler/vite) can resolve — plain Node
 * cannot import them. Rather than crash the whole runtime at startup, we find
 * out once and report thumbnails as unavailable, leaving queued messages in the
 * table for a runtime that can do the work.
 */
async function loadThumbnailConsumer(): Promise<ThumbnailConsumer | null> {
  if (thumbnailConsumer !== undefined) return thumbnailConsumer;
  try {
    const module = await import("../../core/thumbnail/handler");
    thumbnailConsumer = module.handleThumbnailQueue;
  } catch (e) {
    console.warn(
      "Thumbnail generation is unavailable on this runtime (jSquash wasm cannot be loaded):",
      e instanceof Error ? e.message : e,
    );
    thumbnailConsumer = null;
  }
  return thumbnailConsumer;
}
