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
import { containerIndexKey, storageKey, versionStorageKey } from "./shared";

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
 * asset or a version. False when the store did not abort its parts. Then
 * nothing has changed.
 *
 * An upload in parts gives its room back at once. The link of a single upload
 * cannot be withdrawn, so that one keeps its key and its room until
 * `endExpiredUploads` ends it, or the sweep where there is no quota.
 */
export async function endUpload(deps: EndUploadDeps, upload: OpenUpload, now = Date.now()): Promise<boolean> {
  const { sessions, blobRefs } = deps;
  const { id, key, expiresAt, s3UploadId } = upload;
  if (s3UploadId) return release(deps, upload, now);
  const open = (await blobRefs.find(key))?.state === "uploading";
  // No file can arrive for the index that a failed completion may have written.
  const unused = open ? containerIndexKey(key.slice(0, key.lastIndexOf("/"))) : key;
  await blobRefs.giveUp([unused], id, Math.max(now, expiresAt));
  await sessions.delete(id);
  return true;
}

/** Closes the upload, and then its room and its bytes go. */
async function release(deps: EndUploadDeps, { id, key, expiresAt, s3UploadId }: OpenUpload, now: number): Promise<boolean> {
  const { sessions, blobRefs, storage } = deps;
  // The session stays for the next attempt, which needs the ID of the parts.
  if (s3UploadId && !(await partsEnded(deps, key, s3UploadId))) return false;
  await blobRefs.giveUp([key], id, Math.max(now, expiresAt));
  if ((await blobRefs.find(key))?.state === "retired") await storage.delete(key);
  await sessions.delete(id);
  return true;
}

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

/** For the last bytes of a transfer that began before its link expired. */
const LINK_GRACE_MS = 60 * 60 * 1000;
const MAX_UPLOADS_PER_RUN = 50;
/** Reading the session, the abort and a look at the object after it failed, giving the key up and reading it again, the object, the session. */
const CALLS_PER_UPLOAD = 7;
/** Calls of a cleanup run that only `endExpiredUploads` may use: the list and five uploads. */
export const EXPIRED_UPLOADS_RESERVE = 1 + 5 * CALLS_PER_UPLOAD;

/** Ends the uploads that hold room and whose links expired an hour ago. Returns how many it ended. */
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
      if (await release(deps, { id, key, expiresAt: expiredAt, s3UploadId: session?.s3UploadId }, now)) done++;
    } catch (e) {
      console.error(`Could not end the upload of ${key}, left for a later run:`, e);
    }
  }
  return done;
}
