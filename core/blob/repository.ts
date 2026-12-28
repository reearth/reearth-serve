import type { BlobRefKey, ClassicKey } from "./model";
import type { ReservedRoom } from "../usage/quota";

/**
 * - `uploading`: a reservation. One upload may write the object, and only that
 *   upload's row may use it.
 * - `ready`: a blob whose bytes are stored and whose hash is confirmed.
 * - `cancelled`: an upload that no row can come to use, while its link still
 *   works. It holds its room under a quota like one that is `uploading`.
 * - `retired`: an object no row uses or can come to use, kept for its last
 *   readers and writers.
 * - `deleting`: a sweep is removing the object. Final: the row is dropped once
 *   the object is gone, and an upload holds its room until then.
 */
export type BlobState = "uploading" | "cancelled" | "ready" | "retired" | "deleting";

/**
 * A row of the ledger (`blob_refs`, migration 0013). `scope` and `sha256` name
 * the content of a blob; a classic original has neither, so no lookup by
 * content finds it.
 */
export interface BlobRef {
  key: string;
  scope?: string;
  sha256?: string;
  refCount: number;
  state: BlobState;
  /** Since when nothing references the row; absent while something does. */
  zeroSince?: number;
  createdAt: number;
  updatedAt: number;
}

/** An object the sweep has to delete. */
export type Sweepable = Pick<BlobRef, "key" | "state">;

/** A session's reserved key, and when the links that write it expired. */
export type ExpiredUpload = { key: string; expiredAt: number };

/**
 * The ledger of stored originals (ADR-017 §3, §5).
 *
 * References are taken and released only inside `AtomicWrites`, in the batch
 * that creates or deletes the asset or version row, so a count always equals
 * the number of rows holding the key. This port has what happens outside
 * those writes: reserving a key before its bytes are written, finding content,
 * giving keys up, and the sweep. Every transition is one conditional
 * statement.
 */
export interface BlobRefStore {
  find(key: string): Promise<BlobRef | null>;
  /**
   * A `ready` blob of `scope` with these bytes that a row references, or null.
   * One at zero references would do as well, but may be due for the sweep; an
   * upload that picked it could lose it while the body is still arriving.
   */
  findReusable(scope: string, sha256: string): Promise<BlobRefKey | null>;
  /**
   * No longer offer a blob whose object the store does not have, so that the
   * next upload of its content stores it again. Its references stay.
   */
  stopReuse(key: string, now: number): Promise<void>;
  /**
   * Record a new key as `uploading`, before anyone can write it. `since` is
   * when the grace period of an unused reservation starts. Throws if the key
   * is recorded already, or if the row of a classic key exists: that row has
   * used its reservation up, and a second one would have the sweep delete the
   * object from under it. Throws too if the write reaches the database so late
   * that the sweep may have dropped the key, by the database's own clock.
   *
   * With `room`, the reservation also takes that much under the quotas until
   * it ends. Throws `QuotaExceeded`, with nothing recorded, when it is not there.
   */
  reserve(object: BlobRefKey | ClassicKey, since: number, room?: ReservedRoom): Promise<void>;
  /**
   * After a failed row write: retire `keys`, which only the row `rowId` could
   * have used, unless that row was written after all. A reservation among them
   * is no longer valid, so the row cannot appear later either. The container
   * index of a classic zip goes with it, whether or not the caller knows of one.
   */
  giveUp(keys: string[], rowId: string, now: number): Promise<void>;
  /**
   * Closes `key`, which only the row `rowId` could use: `uploading` becomes
   * `cancelled`, and `cancelled` and `deleting` stay. True when no row can use
   * the object any more. False for any other key, and when that row is there: a
   * release without the ledger writes one and leaves the state as it is.
   */
  cancel(key: string, rowId: string, now: number): Promise<boolean>;
  /**
   * The sessions that still hold room under a quota although their links
   * expired at `before` or earlier, in no order. Direct uploads are not among
   * them: they hold none, and may take longer than that.
   */
  listExpiredUploads(before: number, limit: number): Promise<ExpiredUpload[]>;
  /**
   * The keys of deleted originals that a link could still write after the
   * delete, once it was over at `before` or earlier, at most `limit`. Only those
   * that `resentDeleted` has not settled, in no order, so that objects that
   * cannot be deleted do not keep the others waiting. Not among them: a key whose row is
   * there, also when that row has a blob by now, since a reader may still have
   * the object open.
   */
  listResent(before: number, limit: number): Promise<string[]>;
  /** The objects of `keys` were deleted after their links were over. The records stay, for the sweep. */
  resentDeleted(keys: string[], now: number): Promise<void>;
  /**
   * Take objects nothing references out of use: a row at zero references since
   * `zeroBefore` or earlier becomes `deleting`. Returns the keys taken. A key
   * that a row uses after all is not. The record of a classic one is dropped: a
   * release from before the ledger wrote that row. The count of a blob is
   * corrected. The index that an upload may have left next to a reserved zip
   * becomes due.
   */
  markDeleting(keys: string[], zeroBefore: number, now: number): Promise<string[]>;
  /**
   * End a round of deletes: drop the `deleting` records whose objects are
   * `gone`, and move those the store `refused` behind all others.
   */
  finishDeleting(gone: string[], refused: string[], now: number): Promise<void>;
  /**
   * Keys `markDeleting` would accept, and `deleting` ones whose sweep did not
   * finish: at most `perState` of each state, oldest first, so that a backlog
   * of one kind does not hold up the others.
   */
  listSweepable(zeroBefore: number, perState: number): Promise<Sweepable[]>;
  /** Which of `keys` have a ledger row, or an asset or version row that names them. */
  known(keys: string[]): Promise<Set<string>>;
}
