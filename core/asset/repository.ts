import type { Page } from "../page";
import type { AssetMetadata, AssetVersion, StoredFile, UploadSession, UploadPart } from "./model";
import type { Job } from "../job/model";
import type { SiteHost } from "../site/repository";
import type { CompatPublish } from "../compat/repository";
import type { MetadataEdit } from "../compat/model";
import type { NewNotice } from "../compat/notice-store";
import type { BlobRefKey, Retirement } from "../blob/model";

/**
 * Where a new row's original bytes are, and what entitles the row to them
 * (ADR-017 §5). Checked in the batch that writes the row: when it does not
 * hold, the whole batch fails and nothing is recorded.
 *
 * - `classic`: the asset's own key, which this upload reserved. The
 *   reservation is used up, so no second write can rely on it. A classic key
 *   is never shared.
 * - `unreserved`: the same for an upload session from before reservations. The
 *   ledger must have no record of the key: a deleted asset leaves one.
 * - `written`: a blob this upload reserved and wrote. It becomes `ready`.
 * - `shared`: a blob that was already there; it must be `ready`. `reservation`
 *   is the key this upload reserved and did not write; it is retired.
 * - `adopted`: a `ready` blob in place of the classic object that was
 *   uploaded, which is retired. `reserved` says that the upload has a
 *   reservation for the classic key to use up; without one the ledger must
 *   have no record of it, as for `unreserved`.
 */
export type OriginalSource =
  | { kind: "classic"; key: string }
  | { kind: "unreserved"; key: string }
  | { kind: "written"; ref: BlobRefKey }
  | { kind: "shared"; ref: BlobRefKey; reservation: string }
  | ({ kind: "adopted"; reserved: boolean } & BlobAdoption);

/**
 * Switching a row from its classic object to the scope's blob with the same
 * bytes (ADR-017 §4).
 */
export interface BlobAdoption {
  ref: BlobRefKey;
  retire: Retirement;
}

export interface ListResult<T> {
  items: T[];
  cursor?: string;
}

/**
 * An asset's password material (ADR-013 B7).
 *
 * Deliberately *not* part of `AssetMetadata`: that type is what every asset
 * response serialises, and a hash that is never on the object is a hash that
 * cannot leak through a route somebody adds later. It is read on its own, and
 * only for an asset whose `access` is already `password`, so a public asset
 * pays nothing for the separation.
 *
 * `version` is ADR-013 B7's `passwordVersion`: it starts at 0, increments on
 * every password change, and travels inside the auth cookie so a rotation logs
 * every visitor out without server-side session state.
 */
export interface AssetProtection {
  /** Encoded PBKDF2 hash — see `core/access/password.ts`. */
  hash: string;
  /** Base64 salt. */
  salt: string;
  version: number;
}

export type OpenAccess = "public" | "restricted";

export type AccessChange =
  | { access: OpenAccess }
  | { access: "password"; hash: string; salt: string };

export type ListScope =
  | { kind: "session"; sessionId: string }
  | { kind: "project"; projectId: string }
  | { kind: "workspace"; workspaceId: string }
  | { kind: "visible"; workspaceIds: readonly string[]; ownerId: string | null };

export interface ListOptions extends Partial<Page> {
  scope: ListScope;
}

export type AssetPatch = {
  activeVersionId?: string | null;
  expiresAt?: number;
  description?: string | null;
  userMeta?: Record<string, unknown> | null;
  spa?: boolean;
};

export type VersionPatch = Pick<AssetPatch, "userMeta"> & Pick<AssetVersion, "status">;

export interface MetadataStore {
  save(asset: Omit<AssetMetadata, "access">, ttlSeconds: number): Promise<void>;
  find(id: string): Promise<AssetMetadata | null>;
  /** Password material, or null when the asset is not password-protected. */
  findProtection(id: string): Promise<AssetProtection | null>;
  /**
   * Set the access mode and, for `password`, its material. `restricted`
   * clears the material the way `public` does.
   *
   * The store owns the version counter: setting a password increments it, and
   * clearing to `public` drops the hash and the salt but leaves the counter
   * where it is. Both halves of that matter — if the caller supplied the
   * number, unprotecting and re-protecting would restart it at 1 and an
   * outstanding cookie minted at version 1 would come back to life.
   */
  setProtection(
    id: string,
    value: AccessChange,
  ): Promise<void>;
  setAccessIfStill(id: string, from: OpenAccess, to: OpenAccess): Promise<boolean>;
  /**
   * `spa` is ADR-013 C1's SPA fallback flag; see `core/asset/usecase/set-spa.ts`.
   *
   * With `checkExpiry`, the patch is written only while `checkExpiryChange`
   * allows its `expiresAt` for the row as it is at that moment. False when
   * nothing was written for that reason, or because the asset is gone.
   *
   * A patch without fields writes nothing and answers true, without looking
   * whether the asset exists.
   */
  update(
    id: string,
    patch: AssetPatch,
    options?: { checkExpiry: true },
  ): Promise<boolean>;
  /**
   * Writes the fields an extraction job mirrors onto the asset (status, job
   * results, expiry) and nothing else. A no-op when the asset is gone: a
   * mirror must never re-create a deleted asset.
   */
  updateExtraction(asset: AssetMetadata): Promise<void>;
  delete(id: string): Promise<void>;
  list(options: ListOptions): Promise<ListResult<AssetMetadata>>;
}

/** An asset and the version it serves: its active one, else its latest. Null for an asset without versions. */
export interface ServedAsset {
  asset: AssetMetadata;
  version: AssetVersion | null;
}

/**
 * An asset's versions. Its original upload is version 0 once it has an ID
 * (ADR-005); until then, or after it was deleted, no method returns it.
 */
export interface VersionStore {
  /**
   * Insert a new version. The `version` field on the input is ignored —
   * the store assigns the next per-asset version number atomically inside
   * the INSERT, returning the saved row. Concurrent uploaders always get
   * distinct version numbers; no SELECT MAX + INSERT race.
   */
  save(version: AssetVersion): Promise<AssetVersion>;
  find(id: string): Promise<AssetVersion | null>;
  findByAssetId(assetId: string, options?: Page): Promise<ListResult<AssetVersion>>;
  findLatest(assetId: string): Promise<AssetVersion | null>;
  /**
   * By the ID of an asset or of a version. For a version's ID, `version` is
   * that version. Both rows come from one moment. Read apart, the bytes of an
   * old version could go out under the access its asset got later.
   */
  findServed(id: string): Promise<ServedAsset | null>;
  /** By the ID of an asset only, with how many versions it has. */
  findCurrent(assetId: string): Promise<(ServedAsset & { count: number }) | null>;
  /**
   * One version by its per-asset number (ADR-005's `version` column), which is
   * what a `v{n}--` preview host names (ADR-013 B4). Paging `findByAssetId`
   * would read every newer version to find it.
   */
  findByAssetAndNumber(assetId: string, version: number): Promise<AssetVersion | null>;
  update(id: string, patch: VersionPatch): Promise<void>;
  delete(id: string): Promise<void>;
  /**
   * Versions stored before `before` whose hash is still `pending` and that no
   * open verification job covers, at most `limit`. One that has had
   * `maxJobs` jobs is given up on.
   */
  listUnverified?(before: number, maxJobs: number, limit: number): Promise<AssetVersion[]>;
  deleteByAssetId(assetId: string): Promise<{ totalSize: number; count: number }>;
  count(assetId: string): Promise<number>;
}

export type Published = { generation: number | null };

/** A version that cannot be deleted because nothing would be left for the asset to serve. Nothing was written. */
export class LastVersionError extends Error {
  constructor(versionId: string) {
    super(`version ${versionId} is the asset's last one`);
  }
}

/** Version 0 cannot be deleted while its archive is being extracted. Nothing was written. */
export class OriginalInUseError extends Error {
  constructor(versionId: string) {
    super(`version ${versionId} is being extracted`);
  }
}

/** A `CompatPublish` whose session revision or key hold no longer holds: nothing was written. */
export class HoldLost extends Error {
  constructor() {
    super("the upload commit no longer holds its session or lease");
  }
}

/** Another version took the place of the one a new version was to replace: nothing was written. */
export class NotCurrent extends Error {
  constructor() {
    super("the version to replace is no longer the current one");
  }
}

/** The project of the asset or bucket being created does not exist: nothing was written. */
export class ProjectGone extends Error {
  constructor() {
    super("the project no longer exists");
  }
}

/** The asset of the version being created does not exist: nothing was written. */
export class AssetGone extends Error {
  constructor() {
    super("the asset no longer exists");
  }
}

/** The asset that was to go for having expired has not, or an extraction still reads it: nothing was written. */
export class AssetStillNeeded extends Error {
  constructor() {
    super("the asset has not expired, or is being extracted");
  }
}

/**
 * The `CompatPublish` a create write applies for `row`, and a re-read that
 * tells whether a write that failed some other way than `HoldLost` (a lost
 * response, say) applied it anyway.
 */
export type Publishing<Row> = { of(row: Row): CompatPublish; applied(): Promise<boolean> };

export type ExpiredAsset = { asset: AssetMetadata; usageScopes: string[]; cleanupPrefix: string };

/**
 * Writes that must land together or not at all (ADR-012 §3).
 *
 * The individual stores above each issue one statement; an upload or a job
 * status change touches several rows at once, and a partial write leaves the
 * asset, its job and the storage counters disagreeing. There is no interactive
 * transaction — D1 offers only an atomic `batch()` — so each composite write is
 * one method here, and the adapter turns it into one batch.
 *
 * `usageScopes` are `project:<id>` / `workspace:<id>` / `anonymous` counters incremented by
 * the size of the asset or version being written. A create that would take one
 * over its quota throws `QuotaExceeded` and writes nothing (ADR-004).
 */
export interface AtomicWrites {
  /**
   * A new asset, its optional extraction job, its optional hash verification
   * job (ADR-017 §2), its claim on its bytes, and storage-usage increments.
   * With `publish`, also that publish; returns the generation it issued.
   *
   * Fails without writing anything when the asset exists already, or when
   * `original` no longer holds.
   * Throws `ProjectGone` when the asset names a project that does not exist.
   */
  createAsset(input: { asset: AssetMetadata; job?: Job; verificationJob?: Job; usageScopes?: string[]; original?: OriginalSource; publish?: CompatPublish }): Promise<Published>;
  /**
   * A new version, its optional extraction job, its optional hash
   * verification job, storage-usage increments, and its claim on its bytes.
   * Fails without writing anything when the asset is gone, or when `original`
   * no longer holds.
   * Returns the version with the number the store assigned (see `VersionStore.save`).
   * With `publish`, also that publish, and the generation it issued.
   * Throws `AssetGone` when the version's asset does not exist.
   *
   * With `replaces`, the write applies only while that is what the asset
   * serves: the id of its active or else newest version, or the asset's own
   * id when that is version 0 or there is none. Otherwise it throws `NotCurrent`. The same write
   * clears the active version, so the new version is what the asset serves.
   * `replaces: null` clears it too, whatever the asset serves by then.
   */
  createVersion(input: { version: AssetVersion; job?: Job; verificationJob?: Job; usageScopes?: string[]; publish?: CompatPublish; original?: OriginalSource; replaces?: string | null }): Promise<AssetVersion & Published>;
  /**
   * Removes one version row, releases its blob reference (a blob at zero
   * starts its grace period; the object is never deleted here), retires its
   * classic key so that its reservation cannot be made again, and decrements
   * each usage scope by the version's size. `cleanupPrefixes` are recorded in
   * `cleanup_pending` in the same write. Returns false when the row was
   * already gone, in which case nothing changed. The version's number is not
   * given out again. `queuedAt` is the time the prefixes are queued with
   * (default now), for `CleanupPendingStore.remove`.
   *
   * Version 0 is part of the asset's row, which stays and records that its
   * original is gone.
   *
   * Throws `LastVersionError` or `OriginalInUseError`, writing nothing.
   * `rejected` is for a version whose bytes are not the declared ones: it goes
   * even when it is the last, because it must not be served.
   */
  deleteVersion(input: { version: AssetVersion; usageScopes?: string[]; cleanupPrefixes?: string[]; queuedAt?: number; rejected?: boolean }): Promise<boolean>;
  /**
   * A job row plus the row that mirrors its status: the version for a
   * version's job, the asset otherwise. A version's job may still pass the
   * asset, and then changes nothing of it but its expiry. Mirrors update existing rows only, as
   * `MetadataStore.updateExtraction` does: a deleted asset stays deleted.
   *
   * With `seen`, the state the new one was decided on, nothing is written and
   * the answer is false once the job has another state or is gone. Null
   * stands for no job: then the answer is false once there is one.
   *
   * With `needsOriginal`, the write also requires the asset and its first
   * upload to still exist. Otherwise nothing is written and the answer is false.
   */
  saveJob(input: { job: Job; asset?: AssetMetadata; version?: AssetVersion } & (
    | { seen?: Pick<Job, "status" | "updatedAt"> | null; needsOriginal?: undefined }
    | { seen: Pick<Job, "status" | "updatedAt"> | null; needsOriginal: true }
  )): Promise<boolean>;
  /**
   * The verdict of the integrity job (ADR-017 §2): the job row, and
   * `verified` with the computed hash on the asset, or on its version
   * `versionId`, while that row is still `pending`. A deleted or already
   * settled row is left as it is.
   *
   * `adopt` switches the asset to a blob in the same write (ADR-017 §4): the
   * scope holds the bytes just confirmed. See `BlobAdoption`. Assets only.
   */
  saveVerified(input: { job: Job; assetId: string; versionId?: string; sha256: string; adopt?: BlobAdoption }): Promise<void>;
  /**
   * Removes the asset row and all its version rows, decrements each usage
   * scope by the asset's size plus its versions' sizes, and records
   * `cleanupPrefix` in `cleanup_pending`, so the R2 objects are always
   * reclaimed even if the inline delete that follows fails. Decrements apply
   * only while the asset row still exists, so a repeated delete is a no-op.
   *
   * The blob references the asset row and its versions hold are released in
   * the same write (ADR-017 §5). Blob objects are not under `cleanupPrefix`
   * and are never deleted here: one that reaches zero references is swept by
   * the cleanup cron after `BLOB_GRACE_MS`. A classic original is recorded as
   * `retired` too (`classicRetirement`), the asset's and those of its recent
   * versions: an upload URL can outlive the asset and write the object again
   * after the prefix was emptied.
   *
   * With `ifExpiredAt` the write throws `AssetStillNeeded`, changing nothing,
   * unless the asset has expired by then and no extraction of it or of its
   * versions waits or runs: either may have changed since it was read.
   * `queuedAt` is the time `cleanupPrefix` is queued with (default now), for
   * `CleanupPendingStore.remove`.
   *
   * The asset's active site hosts are released (ADR-013 B3) in the same write,
   * stamped `releasedAt` (default now). A failed delete must leave the names serving.
   * Returns the released rows so the caller can drop their cache entries and
   * give up certificates once the write has committed.
   */
  deleteAsset(input: {
    asset: AssetMetadata;
    usageScopes?: string[];
    cleanupPrefix?: string;
    queuedAt?: number;
    releasedAt?: number;
    ifExpiredAt?: number;
    /** Like createVersion.replaces, throw NotCurrent unless this version is still served. */
    ifCurrent?: string;
  }): Promise<{ releasedSiteHosts: SiteHost[] }>;
  /**
   * What `deleteAsset` does for each asset with `ifExpiredAt` and `queuedAt`
   * set to `at`, in one write, for all of them or for none. A throw says only
   * that some asset could not go, or that the answer was lost. Returns the IDs
   * of those that this write deleted, without those that had gone before.
   */
  deleteExpiredAssets(input: { assets: ExpiredAsset[]; at: number }): Promise<string[]>;
  /**
   * Change the user metadata of an asset, or of its later version `versionId`,
   * and record the archive notice the object then owes (ADR-019 section 7).
   * Returns the metadata as it became, or null when the row is gone. Without
   * `versionId` the caller means the asset's first version: the metadata is
   * its version 0's own, or the asset's when it has no version 0. Null too,
   * with nothing changed, once that version was deleted.
   */
  editUserMeta(input: {
    target: { assetId: string; versionId: string | null }; edit: MetadataEdit; notice: NewNotice | null; now: number;
  }): Promise<Record<string, unknown> | null>;
}

/**
 * Per-scope storage counters (ADR-004): `project:<id>` / `workspace:<id>`,
 * and `anonymous` for every asset without a project.
 *
 * Incremented in the same atomic write as the asset row (see `AtomicWrites`),
 * decremented on delete.
 */
export interface StorageUsage {
  totalSize: number;
  assetCount: number;
  updatedAt: number;
}

export interface StorageUsageStore {
  get(scope: string): Promise<StorageUsage | null>;
  /**
   * Throws `QuotaExceeded` when `sizeBytes` more do not fit under a quota of
   * `scopes`, next to what is stored and what unfinished uploads hold. For all
   * the bytes of an unfinished upload, `upload` is its ID, or the key that its
   * session reserved: what it holds itself is then not counted a second time.
   */
  admit(scopes: string[], sizeBytes: number, upload?: string): Promise<void>;
  /** The same for a presigned session that declares `sizeBytes`. Returns the most that it can hold, null without a quota. */
  admitSession(scopes: string[], sizeBytes: number): Promise<number | null>;
  /** `assetCount` is the number of assets added or removed: 0 for a version. */
  increment(scope: string, sizeBytes: number, assetCount: number): Promise<void>;
  decrement(scope: string, sizeBytes: number, assetCount: number): Promise<void>;
}

/** What a `FileStorage.put` reports about the bytes it stored (ADR-017 §2). */
export interface PutResult {
  /** SHA-256 of the stored bytes, lowercase hex, as computed or confirmed by the store. */
  sha256: string;
}

export interface FileStorage {
  /**
   * Store `body` under `key`.
   *
   * Integrity (ADR-017 §2) lives here because hashing a stream is runtime
   * specific (`crypto.DigestStream` on Workers, `node:crypto` on Node):
   *
   * - `options.sha256` declared → the store verifies the bytes against it and,
   *   on a mismatch, throws `ChecksumMismatchError` having written **nothing**.
   * - not declared → the store hashes the stream as it is written.
   *
   * Either way the result carries the SHA-256 of what was stored.
   */
  put(key: string, body: ReadableStream<Uint8Array>, contentType: string, size: number, options?: { contentEncoding?: string; sha256?: string; originalSize?: number }): Promise<PutResult>;
  /**
   * Read `body` to its end and hash it, storing nothing. The body must be
   * exactly `size` bytes, enforced as `put` enforces it (the thrown message
   * names the "declared Content-Length").
   *
   * What a direct upload does instead of `put` when its blob already holds
   * the declared bytes (ADR-017 §4): the body is still received and checked
   * in full, it is just not written again.
   */
  digest(body: ReadableStream<Uint8Array>, size: number): Promise<PutResult>;
  get(key: string, range?: { offset: number; length: number }): Promise<StoredFile | null>;
  /**
   * `etag` is in HTTP form (quoted), the same form `get` returns.
   * `sha256` (lowercase hex) is present only when the store itself holds a
   * SHA-256 for the object — R2 does when the upload supplied one, which is
   * how a presigned single PUT's checksum is confirmed at completion.
   * `uploadedAt` (epoch ms) is when the object was last written, when the
   * store reports it; the blob orphan sweep (ADR-017 §5) leaves an object
   * alone without it.
   */
  head(key: string): Promise<{ size: number; contentEncoding?: string; etag?: string; sha256?: string; uploadedAt?: number } | null>;
  delete(key: string): Promise<void>;
  /**
   * Optional batch delete. R2 supports up to 1000 keys per call; cleanup paths
   * use this to stay under the Worker subrequest cap. Implementations without
   * batch support can omit this and callers will fall back to per-key delete.
   */
  deleteMany?(keys: string[]): Promise<void>;
  list(prefix: string, options?: { limit?: number; cursor?: string }): Promise<{ keys: string[]; cursor?: string }>;
}

export interface UploadSessionStore {
  save(session: UploadSession, ttlSeconds: number): Promise<void>;
  find(id: string): Promise<UploadSession | null>;
  delete(id: string): Promise<void>;
}

/** A presigned single PUT: the URL, plus any headers the signature binds that the client must send verbatim. */
export interface PresignedPut {
  url: string;
  /** Extra headers beyond `Content-Type` / `Content-Encoding`, e.g. `x-amz-checksum-sha256`. */
  headers: Record<string, string>;
}

export interface PresignedPutOptions {
  contentEncoding?: string;
  sha256?: string;
  createOnly?: boolean;
}

export class InvalidPartsError extends Error {
  constructor() {
    super("Check the uploaded parts, their order and their ETags, then complete the upload again.");
    this.name = "InvalidPartsError";
  }
}

export interface PresignedUrlGenerator {
  /**
   * `options.sha256` (lowercase hex) asks the store to verify the upload
   * against it on write (ADR-017 §2); the header that carries it is signed into
   * the URL and returned in `headers`.
   *
   * `options.createOnly` asks the store to refuse the write with 412 when the
   * key already holds an object, by a header handled the same way. Not for a
   * key that is meant to be written again, such as a thumbnail's.
   */
  generatePutUrl(key: string, contentType: string, expiresInSeconds: number, options?: PresignedPutOptions): Promise<PresignedPut>;
  createMultipartUpload(key: string, contentType: string, options?: { contentEncoding?: string }): Promise<string>;
  generateUploadPartUrl(key: string, uploadId: string, partNumber: number, expiresInSeconds: number): Promise<string>;
  completeMultipartUpload(key: string, uploadId: string, parts: UploadPart[]): Promise<void>;
  /** Afterwards the store takes no more parts. An upload that is over already is no error. */
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
}
