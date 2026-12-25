/** SQL that more than one store uses to delete assets and what they leave behind (ADR-000). */

/**
 * Ends an insert into `cleanup_pending`. A prefix that is queued already gets a
 * later time than it had, so a run that is emptying it does not take it out.
 */
export const CLEANUP_REQUEUE =
  "ON CONFLICT (prefix) DO UPDATE SET created_at = MAX(excluded.created_at, cleanup_pending.created_at + 1)";

export type PendingPrefix = { prefix: string; queuedAt: number };

/** An extraction of the `assets` row, or of one of its versions, still reads its archive. */
export const IN_EXTRACTION =
  `EXISTS (SELECT 1 FROM jobs WHERE asset_id = assets.id
     AND type = 'archive-extraction' AND status IN ('pending', 'running'))`;

/** An asset that a run at ?1 may delete. */
export const EXPIRED = `expires_at > 0 AND expires_at < ?1 AND NOT ${IN_EXTRACTION}`;
