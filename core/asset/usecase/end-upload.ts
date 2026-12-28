/**
 * How an open upload ends that never becomes an asset or a version (ADR-004).
 *
 * It holds room under the quotas while its key is reserved. The room is given
 * back only when nothing more can arrive under that key.
 */
import type { BlobRefStore } from "../../blob/repository";
import type { SubrequestBudget } from "../../cleanup/usecase";
import type { UploadSession } from "../model";
import type { FileStorage, PresignedUrlGenerator, UploadSessionStore } from "../repository";
import { storageKey, versionStorageKey } from "./shared";

/** For the last bytes of a transfer that began before its link expired. */
const LINK_GRACE_MS = 60 * 60 * 1000;

export interface EndUploadDeps {
  sessions: UploadSessionStore;
  blobRefs: BlobRefStore;
  storage: FileStorage;
  presignedUrls: PresignedUrlGenerator | null;
}

/** An upload that was started. `key` is the one its session reserved. */
export type OpenUpload = Pick<UploadSession, "id" | "expiresAt" | "s3UploadId"> & { key: string };

export function openUpload({ id, assetId, filename, expiresAt, s3UploadId }: UploadSession): OpenUpload {
  return { id, expiresAt, s3UploadId, key: assetId ? versionStorageKey(assetId, id, filename) : storageKey(id, filename) };
}

/**
 * Ends an upload that no completion may use any more, unless it has become an
 * asset or a version. False when the store did not abort its parts or did not
 * delete them. Then it keeps its room, and can be ended again.
 *
 * An upload in parts gives its room back at once. The link of a single upload
 * cannot be withdrawn, so that one is only cancelled, and keeps its room until
 * `endExpiredUploads` ends it, or the sweep where there is no quota.
 */
export async function endUpload(deps: EndUploadDeps, upload: OpenUpload, now = Date.now()): Promise<boolean> {
  // The session stays for the next attempt, which needs the ID of the parts.
  if (!(await closeUpload(deps, upload, now))) return false;
  await deps.sessions.delete(upload.id);
  return true;
}

/** `endUpload` for a caller that still needs the session. */
export async function closeUpload(deps: EndUploadDeps, upload: OpenUpload, now = Date.now()): Promise<boolean> {
  const linkOver = now >= upload.expiresAt + LINK_GRACE_MS;
  if (upload.s3UploadId || linkOver) return release(deps, upload, now);
  // The ledger does not know the key of a session from before reservations.
  if (!(await deps.blobRefs.cancel(upload.key, upload.id, now))) await giveUp(deps, upload, now);
  return true;
}

/** Closes the upload, and then its bytes and its room go, in this order. */
async function release(deps: EndUploadDeps, upload: OpenUpload, now: number): Promise<boolean> {
  const { key, s3UploadId } = upload;
  if (s3UploadId && !(await partsEnded(deps, key, s3UploadId))) return false;
  // Otherwise a row may have the object. When the sweep is done with the key, `giveUp` has it swept once more.
  if (await deps.blobRefs.cancel(key, upload.id, now)) {
    try {
      await deps.storage.delete(key);
    } catch (e) {
      console.error(`Could not delete the upload ${key}, and the cleanup tries again:`, e);
      return false;
    }
  }
  await giveUp(deps, upload, now);
  return true;
}

const giveUp = ({ blobRefs }: EndUploadDeps, { id, key, expiresAt }: OpenUpload, now: number) =>
  blobRefs.giveUp([key], id, Math.max(now, expiresAt));

/** Whether the store takes no more parts: it aborted the upload, or has joined them already. */
async function partsEnded({ storage, presignedUrls }: EndUploadDeps, key: string, uploadId: string): Promise<boolean> {
  try {
    if (!presignedUrls) throw new Error("presigned uploads are off");
    await presignedUrls.abortMultipartUpload(key, uploadId);
    return true;
  } catch (e) {
    if (await storage.head(key)) return true;
    console.error(`Could not abort the multipart upload of ${key}, and the cleanup tries again:`, e);
    return false;
  }
}

const MAX_UPLOADS_PER_RUN = 50;
/** Reading the session, the abort and a look at the object after it failed, closing the key, the object, giving the key up, the session. */
const CALLS_PER_UPLOAD = 7;
/** Calls of a cleanup run that only `endExpiredUploads` may use: the list and five uploads. */
export const EXPIRED_UPLOADS_RESERVE = 1 + 5 * CALLS_PER_UPLOAD;

/** Ends the uploads that hold room and whose links expired an hour ago. Returns how many are over now, also when something else ended them meanwhile. */
export async function endExpiredUploads(deps: EndUploadDeps, budget: SubrequestBudget, now = Date.now()): Promise<number> {
  const due = await deps.blobRefs.listExpiredUploads(now - LINK_GRACE_MS, MAX_UPLOADS_PER_RUN);
  budget.charge();
  let done = 0;
  for (const { key, expiredAt } of due) {
    if (!budget.canAfford(CALLS_PER_UPLOAD)) break;
    budget.charge(CALLS_PER_UPLOAD);
    try {
      const id = key.split("/").at(-2)!;
      const session = await deps.sessions.find(id);
      if (!(await release(deps, { id, key, expiresAt: expiredAt, s3UploadId: session?.s3UploadId }, now))) continue;
      await deps.sessions.delete(id);
      done++;
    } catch (e) {
      console.error(`Could not end the upload of ${key}, left for a later run:`, e);
    }
  }
  return done;
}
