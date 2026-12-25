import type { Checksum } from "./checksum";
import type { CommitOwner, UploadId, UploadPhase } from "./model";

export type UploadPart = {
  partNumber: number;
  stagedKey: string;
  size: number;
  md5: Uint8Array;
  checksum: Checksum | null;
  /** Copied from an object that is not public, so the finished object must not become public by default. */
  restrictedSource: boolean;
  uploadedAt: number;
};

export type PartWrite =
  /** `replaced` is the staged key of the part this one replaced. */
  | { kind: "stored"; replaced: string | null }
  | { kind: "closed" }
  | { kind: "full" }
  | { kind: "too_large" };

/** What the parts of one upload may come to: how many, and how many bytes in all. */
export type PartLimits = { parts: number; bytes: number };

export type Sealed = Extract<UploadPhase, { state: "committing" }> & { owner: CommitOwner };

/**
 * The parts of an S3 multipart upload. They arrive in parallel, so they are
 * rows of their own and leave the session's revision alone.
 */
export interface UploadPartStore {
  /**
   * Store or replace a part, only while the session is open at `now` and stays within `atMost`. Throws `QuotaExceeded`,
   * with nothing changed, when the parts of the session no longer fit.
   */
  put(id: UploadId, part: UploadPart, now: number, atMost: PartLimits): Promise<PartWrite>;
  /** The bytes of the upload's other parts, which `partNumber` would come on top of. */
  bytesBeside(id: UploadId, partNumber: number): Promise<number>;
  /** Ascending by part number, after `after`. */
  list(id: UploadId, after: number, limit: number): Promise<UploadPart[]>;
  /**
   * Move the open session from `revision` to `phase` only if every one of
   * `stagedKeys` is still a stored part, and drop the other parts' rows in
   * the same step. No part can be stored or replaced afterwards.
   */
  seal(id: UploadId, revision: number, phase: Sealed, stagedKeys: string[]): Promise<boolean>;
}
