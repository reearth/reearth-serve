import type { BindingKey, ClaimToken } from "./repository";
import type { BucketName, CompatBucket, ObjectKey } from "./model";

/**
 * A deleted key, or everything under a folder that was an archive's content.
 * While a bucket has an upstream, its deletes leave these behind so that the
 * upstream's copy stays hidden. They are never cleared: the upstream is asked
 * only about a key that names nothing in Serve, so a later write shows anyway.
 */
export type Tombstone = { scope: "object" | "folder"; key: string };

export interface TombstoneStore {
  add(bucket: BucketName, tombstones: Tombstone[], now: number): Promise<void>;
  /** Hide an upstream key only while it has no binding and the folder still names the same asset. */
  addIfUnbound(bucket: CompatBucket, key: ObjectKey, folderAsset: string | null, now: number): Promise<boolean>;
  /** Whether any of `tombstones` exists. */
  covers(bucket: BucketName, tombstones: Tombstone[]): Promise<boolean>;
  /** Those of `keys` that have an "object" tombstone. */
  buried(bucket: BucketName, keys: ObjectKey[]): Promise<Set<ObjectKey>>;
}

export const IMPORT_STATES = ["queued", "running", "done", "skipped", "failed"] as const;
export type ImportState = (typeof IMPORT_STATES)[number];

/** What the arriving bytes were checked against besides their length. */
export type ImportCheck = "md5" | "crc32c" | "size";

export type ImportStep = {
  bucket: BucketName;
  key: ObjectKey;
  state: ImportState;
  attempts: number;
  error: string | null;
  /** The asset the current attempt writes, new for each one, so it also tells attempts apart. */
  assetId: string | null;
  verifiedBy: ImportCheck | null;
};

/** One attempt at a step. It holds the step only while the row still names `assetId`. */
export type ImportAttempt = Pick<ImportStep, "bucket" | "key" | "attempts"> & { assetId: string };

export type ImportSettlement =
  | { state: "queued"; error: string; nextAt: number }
  | { state: "skipped" | "failed"; error: string };

export type ImportFailure = { key: string; error: string | null; attempts: number; updatedAt: number };

export type ImportSummary = { counts: Record<ImportState, number>; failures: ImportFailure[] };

/** The bucket's steps that copy an upstream object into Serve (ADR-019 section 7). */
export interface ImportStore {
  /** Add steps for keys that have none, while the bucket exists. `retry` also queues failed and skipped ones again. */
  enqueue(bucket: BucketName, keys: ObjectKey[], now: number, retry: boolean): Promise<void>;
  /**
   * Take the step that has been due longest, of the bucket whose last turn is
   * longest ago: a queued one, or a running one whose holder stopped renewing.
   * `abandoned` is the asset a dead attempt may have written, named again by
   * every claim until `removed`.
   */
  claim(now: number, until: number, assetId: string): Promise<{ attempt: ImportAttempt; abandoned: string | null } | null>;
  /** What `claim` called abandoned is gone. Called before the attempt writes anything itself. False once another attempt took the step. */
  removed(attempt: ImportAttempt): Promise<boolean>;
  /** False once another attempt took the step. */
  renew(attempt: ImportAttempt, until: number): Promise<boolean>;
  /**
   * Bind the attempt's asset and mark the step done, both or neither. Nothing
   * happens when the attempt lost its step or its claim, when a tombstone
   * covers the key, or when the bucket's upstream is no longer `upstream`.
   */
  bind(
    attempt: ImportAttempt, hold: { key: BindingKey; token: ClaimToken },
    terms: { upstream: string; unless: Tombstone[]; verifiedBy: ImportCheck; now: number },
  ): Promise<boolean>;
  settle(attempt: ImportAttempt, settlement: ImportSettlement, now: number): Promise<boolean>;
  stateOf(bucket: BucketName, key: ObjectKey): Promise<ImportState | null>;
  /** The step that made `assetId`, once it is done. */
  importedAs(bucket: BucketName, key: ObjectKey, assetId: string): Promise<boolean>;
  summary(bucket: BucketName, failures: number): Promise<ImportSummary>;
}
