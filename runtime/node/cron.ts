import { handleScheduled } from "../../core/cleanup/handler";
import { handleEventSchedule } from "../../core/event/scheduled";
import { handleQueue } from "../../core/extraction/handler";
import { touchPendingJob } from "../../core/job/usecase";
import type { QueueMessage } from "../../core/queue/port";
import { consumeThumbnails } from "../../core/thumbnail/consumer";
import type { SqlJobQueue } from "../../adapters/sql/queue";
import type { NodeRuntime } from "./deps";

/** After this long, a tick takes no other message from a queue and leaves the rest to the next one. */
const QUEUE_BUDGET_MS = 45_000;
const RENEW_MS = 5 * 60 * 1000;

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
  const { deps, extractionQueue, thumbnailQueue, kv, thumbnailThread: thread } = runtime;
  const skipped: string[] = [];

  await handleEventSchedule(deps, null);
  // The queues are drained even when a cleanup step failed, which the caller is told at the end.
  const cleanup = await handleScheduled(deps).then(() => null, (error: unknown) => ({ error }));
  // After the pass above gave up on silent runs, and before the queue starts new
  // ones. Queued work can still run when Docker does not answer this once.
  await runtime.sweepContainers().catch((e: unknown) => console.error("Could not remove old containers:", e));

  const extraction = await drain(extractionQueue, (message) => handleQueue([message], deps), ({ jobId }) => touchPendingJob(deps.jobs, jobId));

  let thumbnail = 0;
  const { inline, container } = deps.thumbnails.generators;
  if (inline || container) {
    thumbnail = await drain(thumbnailQueue, (message) => consumeThumbnails([message], deps, thread.generate));
  } else {
    skipped.push("thumbnail");
  }

  const kvSwept = await kv.sweepExpired();
  if (cleanup) throw cleanup.error;

  return { extraction, thumbnail, kvSwept, ...(skipped.length > 0 && { skipped }) };
}

/**
 * One by one, because hashing a file or making thumbnails can take a minute.
 * What a tick has no time for stays free for others, and what it finished is
 * settled at once.
 */
async function drain<T>(queue: SqlJobQueue<T>, consume: (message: QueueMessage<T>) => Promise<void>, keepAlive?: (body: T) => Promise<void>): Promise<number> {
  const deadline = Date.now() + QUEUE_BUDGET_MS;
  let handled = 0;
  do {
    const [message] = await queue.receive(1);
    if (!message) break;
    // A large file takes longer to hash than a lease lasts, and than the pass above waits for a job.
    const renewal = setInterval(() => {
      Promise.all([queue.renew(), keepAlive?.(message.body)]).catch((e: unknown) => console.error("Could not renew a lease:", e));
    }, RENEW_MS);
    try {
      await consume(message);
    } finally {
      clearInterval(renewal);
      // Written even if the consumer threw, so what it finished is not done again.
      await queue.flush();
    }
    handled++;
  } while (Date.now() < deadline);
  return handled;
}
