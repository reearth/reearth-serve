export interface PendingCleanup {
  prefix: string;
  createdAt: number;
}

/** How many wait, and since when the one that waits longest does. */
export type Waiting = { count: number; since: number };

/**
 * Records R2 prefixes whose synchronous deletion (e.g. DELETE /assets/:id)
 * couldn't be completed within the HTTP request's subrequest budget. The
 * scheduled worker drains these entries over subsequent ticks.
 */
export interface CleanupPendingStore {
  /** Queues the prefix, or moves it to the end with a later `createdAt` when it is queued already. */
  add(prefix: string): Promise<void>;
  list(limit: number): Promise<PendingCleanup[]>;
  /**
   * Removes each prefix unless it was queued again after `queuedBy`: objects
   * written since then may not have been in the listing that emptied it.
   */
  remove(prefixes: string[], queuedBy: number): Promise<void>;
  /**
   * What a run has left to do: the expired assets it may delete, and the queued
   * prefixes. A prefix waits since it was queued or last moved to the end.
   */
  backlog?(now: number): Promise<{ expired: Waiting; queued: Waiting }>;
}
