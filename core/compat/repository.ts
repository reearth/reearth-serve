/**
 * The compat_* tables behind one port (ADR-019).
 *
 * `claim`, `bind`, `releaseClaim`, `lease`, `records` and `updateUpload`
 * are each one atomic step with compare-and-set semantics, so two writers
 * racing on one key or one upload session cannot both win.
 */
import type {
  Binding, BindingKind, BucketName, CompatBucket, CompatCredential, CredentialId,
  ExactHashes, FolderKey, ObjectInfo, ObjectKey, UploadId, UploadPhase, UploadSession,
} from "./model";
import type { AccessKeyStore } from "./access-key";
import type { UploadPartStore } from "./parts";
import type { ImportStore, TombstoneStore } from "./import-store";
import type { NoticeStore } from "./notice-store";

export type BindingKey = ObjectKey | FolderKey;

export type ClaimToken = string & { readonly __brand: "ClaimToken" };

export function newClaimToken(): ClaimToken {
  return crypto.randomUUID() as ClaimToken;
}

export type LeaseToken = string & { readonly __brand: "LeaseToken" };

export function newLeaseToken(): LeaseToken {
  return crypto.randomUUID() as LeaseToken;
}

export function generationSeed(): number {
  return Date.now() * 1000;
}

export type VersionRecord = { generation: number; hashes: ExactHashes | null };

export type RecordRef = { objectRef: string; assetId: string; hashes?: ExactHashes };

export type ClaimResult =
  /** This call inserted the claim or took over a stale one. `token` guards bind and release. */
  | { kind: "claimed"; token: ClaimToken }
  /** The key already names an asset. */
  | { kind: "bound"; binding: Binding }
  /** Another writer's fresh claim holds the key. Retryable. */
  | { kind: "busy" };

export type DeleteBucketResult = "deleted" | "absent" | "not_empty";

export type BucketPatch = Partial<Pick<CompatBucket, "defaultObjectAccess" | "upstream">>;

export type BucketUpdate = { previous: CompatBucket; bucket: CompatBucket };

/**
 * A resumable commit's publish (ADR-019 §3), applied by `AtomicWrites` in the
 * same atomic write as the asset or version row it names. The write applies
 * only while the session is still at `upload.revision` and `hold` still holds:
 * the unfilled claim `token` for a new key, which the write fills with
 * `assetId`, or the lease `token` on the binding that names `assetId` for an
 * overwrite, whose pinned version the write clears. An overwrite with
 * `hold.replaces` also needs that to be what the asset serves, as for
 * `AtomicWrites.createVersion`. In the same write the
 * next generation is issued from the bucket's high mark, the hash record of
 * `objectRef` is stored at it, the `reclaim` prefixes (the bytes of the
 * session's earlier owners) are queued for cleanup, and the session moves to
 * committed with `result` at it. Otherwise nothing is written and the write throws `HoldLost`.
 */
export type CompatPublish = {
  upload: { id: UploadId; revision: number };
  hold: { kind: "claim" | "lease"; bucket: BucketName; key: BindingKey; token: string; assetId: string; replaces?: string };
  record: { objectRef: string; hashes: ExactHashes };
  result: Omit<ObjectInfo, "generation">;
  reclaim: string[];
};

/** Buckets one project may hold. Names are shared by every project of a server. */
export const BUCKET_QUOTA = 20;

/**
 * An unfinished upload keeps its staged bytes for 7 days. The usual clients
 * have 4 to 10 uploads under way at once, so this leaves room for a hundred of
 * them on one key, or for 140 abandoned uploads on every day of those seven.
 */
export const OPEN_UPLOADS_PER_CREDENTIAL = 1000;

export class BucketQuotaReached extends Error {}

export interface CompatStore {
  /** Access key pairs of the S3 front end. `deleteBucket` revokes them and `deleteProject` deletes them. */
  readonly accessKeys: AccessKeyStore;
  readonly parts: UploadPartStore;
  /** Deleting an asset also adds the tombstones of its keys, in the same atomic write, in a bucket with an upstream. */
  readonly tombstones: TombstoneStore;
  readonly imports: ImportStore;
  /** Deleting an asset drops its notices in the same atomic write. */
  readonly notices: NoticeStore;

  findBucket(name: BucketName): Promise<CompatBucket | null>;
  listBuckets(projectId: string): Promise<CompatBucket[]>;
  /**
   * False when the name is taken, in any project. Throws `ProjectGone` when the
   * bucket's project does not exist, and `BucketQuotaReached` when the project holds
   * `BUCKET_QUOTA` already, checked in the write itself. A new bucket's high mark starts at `generationSeed()`.
   */
  insertBucket(bucket: CompatBucket): Promise<boolean>;
  /**
   * Remove an empty bucket of `projectId`, revoke its credentials at
   * `revokedAt`, drop its upload sessions and queue their staged bytes for
   * cleanup, all or nothing. A bucket that
   * still binds a key is left alone.
   */
  deleteBucket(projectId: string, name: BucketName, revokedAt: number): Promise<DeleteBucketResult>;
  updateBucket(projectId: string, name: BucketName, patch: BucketPatch): Promise<BucketUpdate | null>;

  /** Bound rows only; a claim with no asset yet reads as absent. */
  findBinding(bucket: BucketName, key: BindingKey): Promise<Binding | null>;
  /** The bound rows among `keys`, in one read. */
  findBindings(bucket: BucketName, keys: BindingKey[]): Promise<Binding[]>;
  /** Claim `key` at `now`. A claim older than `staleBefore` is abandoned and may be taken over. */
  claim(bucket: BucketName, key: BindingKey, kind: BindingKind, now: number, staleBefore: number): Promise<ClaimResult>;
  /**
   * Fill the claim `token` with `assetId`. True when the row now names
   * `assetId`, including a repeat of the same bind; false when the claim was
   * lost to a takeover or the key names another asset.
   */
  bind(bucket: BucketName, key: BindingKey, token: ClaimToken, assetId: string): Promise<boolean>;
  /** Drop the claim `token` this writer failed to fill. No-op once bound or taken over. */
  releaseClaim(bucket: BucketName, key: BindingKey, token: ClaimToken): Promise<void>;
  /** Nothing happens once the key names another asset. */
  deleteBinding(bucket: BucketName, key: BindingKey, assetId: string): Promise<void>;
  /**
   * Lease the bound `key` at `now` for one overwrite or delete. False while
   * another fresh lease (not older than `staleBefore`) holds it, or when the
   * key is not bound.
   */
  lease(bucket: BucketName, key: BindingKey, token: LeaseToken, now: number, staleBefore: number): Promise<boolean>;
  /** Refresh the lease `token` at `now`. False once it was released, taken over or swept. */
  renewLease(bucket: BucketName, key: BindingKey, token: LeaseToken, now: number): Promise<boolean>;
  /** Refresh the unfilled claim `token` at `now`. False once it was released, taken over or swept. */
  renewClaim(bucket: BucketName, key: BindingKey, token: ClaimToken, now: number): Promise<boolean>;
  /** Drop the lease `token`. No-op once it was taken over or the row is gone. */
  releaseLease(bucket: BucketName, key: BindingKey, token: LeaseToken): Promise<void>;
  /** Bound rows with key in [from, until), ascending by key, at most `limit`. */
  scanBindings(bucket: BucketName, from: string, until: string | null, limit: number): Promise<Binding[]>;

  /**
   * The record of each ref, keyed by `objectRef`. A ref with no record gets
   * one at the next generation above `bucket`'s high mark, which rises with
   * it, all in one atomic write, so every generation is unique in the bucket
   * and later than every one issued before. A stored record keeps its
   * generation, so concurrent callers converge on the first; a ref's `hashes`
   * fill a stored record that has none. The high mark survives object
   * deletes. Refs of a bucket that is gone are left out.
   */
  records(bucket: BucketName, refs: RecordRef[]): Promise<Map<string, VersionRecord>>;

  findCredential(id: CredentialId): Promise<CompatCredential | null>;
  findCredentialByEmail(clientEmail: string): Promise<CompatCredential | null>;
  /**
   * Insert only while the credential's bucket exists in its project, checked
   * in the same step as the insert. False when the bucket is gone.
   */
  insertCredential(credential: CompatCredential): Promise<boolean>;
  listCredentials(projectId: string): Promise<CompatCredential[]>;
  /** Revoke a credential of `projectId`. Keeps the first revocation time. False when no such credential. */
  revokeCredential(projectId: string, id: CredentialId, at: number): Promise<boolean>;

  /**
   * Insert unless the session's credential has `OPEN_UPLOADS_PER_CREDENTIAL`
   * unfinished ones that have not expired at `now`, counted in the write
   * itself. False when it has. Its bytes count under the quotas of `usageScopes`
   * from then on, until it ends.
   */
  createUpload(session: UploadSession, now: number, usageScopes?: string[]): Promise<boolean>;
  findUpload(id: UploadId): Promise<UploadSession | null>;
  /**
   * Set the phase and bump the revision, only from `revision`, and queue the `reclaim` prefixes for cleanup in the
   * same write. False when another request moved the session first, or it is gone. Throws `QuotaExceeded`, with nothing
   * changed, when the bytes the session has received no longer fit.
   */
  updateUpload(id: UploadId, revision: number, phase: UploadPhase, reclaim?: string[]): Promise<boolean>;
  /**
   * Remove at most `limit` sessions that expired before `now`, oldest first,
   * and in the same step queue what they staged. One whose commit has had an
   * owner since `ownedSince` stays. Returns how many went.
   */
  sweepUploads(now: number, ownedSince: number, limit: number): Promise<number>;
  /**
   * Remove the session and its parts, only from `revision`, and queue for cleanup in the same write what it staged and
   * what an owner that never published may have streamed. False when it moved first or is gone.
   */
  deleteUpload(id: UploadId, revision: number): Promise<boolean>;
  /** Drop claims that never named an asset and clear leases, each held since before `staleBefore`. */
  sweepStaleHolds(staleBefore: number): Promise<{ claims: number; leases: number }>;
}
