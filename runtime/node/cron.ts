import { handleScheduled } from "../../core/cleanup/handler";
import { handleEventSchedule } from "../../core/event/scheduled";
import { handleQueue } from "../../core/extraction/handler";
import { consumeThumbnails } from "../../core/thumbnail/consumer";
import type { QueueMessage } from "../../core/queue/port";
import type { SqlJobQueue } from "../../adapters/sql/queue";
import type { NodeRuntime } from "./deps";

/** How many queued messages one tick may claim per queue. */
const BATCH_SIZE = 50;
/** After this long, a tick starts no other image and leaves the rest to the next one. */
const THUMBNAIL_BUDGET_MS = 45_000;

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
 * consumers: the cleanup/retrigger pass, then a drain of each outbox queue,
 * then the kv sweep.
 *
 * Called from `POST /internal/cron`; there is no in-process timer, so the
 * operator decides the cadence (systemd timer, k8s CronJob, `while sleep`).
 */
export async function runCron(runtime: NodeRuntime): Promise<CronResult> {
  const { deps, extractionQueue, kv } = runtime;
  const skipped: string[] = [];

  // Queued work can still run when Docker does not answer this once.
  await runtime.sweepContainers().catch((e: unknown) => console.error("Could not remove old containers:", e));
  await handleEventSchedule(deps, null);
  // The queues are drained even when a cleanup step failed, which the caller is told at the end.
  const cleanup = await handleScheduled(deps).then(() => null, (error: unknown) => ({ error }));

  const extraction = await drain(extractionQueue, (messages) => handleQueue(messages, deps), BATCH_SIZE);

  let thumbnail = 0;
  const { inline, container } = deps.thumbnails.generators;
  if (inline || container) {
    thumbnail = await drainThumbnails(runtime);
  } else {
    skipped.push("thumbnail");
  }

  const kvSwept = await kv.sweepExpired();
  if (cleanup) throw cleanup.error;

  return { extraction, thumbnail, kvSwept, ...(skipped.length > 0 && { skipped }) };
}

async function drain<T>(
  queue: SqlJobQueue<T>,
  consume: (messages: QueueMessage<T>[]) => Promise<void>,
  batchSize: number,
): Promise<number> {
  const messages = await queue.receive(batchSize);
  if (messages.length === 0) return 0;
  try {
    await consume(messages);
  } finally {
    // Written even if the consumer threw, so what it finished is not done again.
    await queue.flush();
  }
  return messages.length;
}

/** One by one, since an image can take a minute: what this tick has no time for stays free for others. */
async function drainThumbnails({ deps, thumbnailQueue, thumbnailThread }: NodeRuntime): Promise<number> {
  const deadline = Date.now() + THUMBNAIL_BUDGET_MS;
  let handled = 0;
  do {
    const received = await drain(thumbnailQueue, (messages) => consumeThumbnails(messages, deps, thumbnailThread.generate), 1);
    if (received === 0) break;
    handled++;
  } while (Date.now() < deadline);
  return handled;
}
