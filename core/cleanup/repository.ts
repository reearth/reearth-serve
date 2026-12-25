export interface PendingCleanup {
  prefix: string;
  createdAt: number;
}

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
   * Removes the prefix unless it was queued again after `queuedBy`: objects
   * written since then may not have been in the listing that emptied it.
   */
  remove(prefix: string, queuedBy: number): Promise<void>;
}
