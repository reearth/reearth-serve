import type { AssetMetadata, AssetVersion, UploadPart, UploadSession } from "../model";
import { detectArchiveFormat } from "../model";
import type { ArchiveSettings } from "../archive-settings";
import { AssetGone, type AtomicWrites, type FileStorage, type MetadataStore, type PresignedUrlGenerator, type StorageUsageStore, type UploadSessionStore, type VersionStore } from "../repository";
import type { ArchiveCache } from "../../archive";
import { findAdoption, writeWithAdoption } from "../../blob/adoption";
import type { BlobRefStore } from "../../blob/repository";
import type { ExtractionMessage } from "../../extraction/handler";
import { storedMediaType } from "../../file/media-type";
import type { JobQueue } from "../../queue/port";
import type { ThumbnailMessage } from "../../thumbnail/queue";
import { DeclaredSizeExceededError, UploadUnderVerificationError } from "../integrity";
import { newVersionVerificationJob, versionVerificationMessage, type VersionVerificationMessage } from "../version-verification";
import { finaliseArchive, writtenKeys } from "./finalise-archive";
import { endRefusedSession, inspectUpload, uploadedObject } from "./session-object";
import { versionRoot, versionStorageKey } from "./shared";
import { enqueueVersionWork, versionRows, versionUploadResult, type UploadVersionResult } from "./version-row";

export type VersionUploadSession = UploadSession & { assetId: string };

export function isVersionUploadSession(session: UploadSession): session is VersionUploadSession {
  return session.assetId !== undefined;
}

export interface CompleteVersionUploadDeps {
  sessions: UploadSessionStore;
  versions: VersionStore;
  writes: AtomicWrites;
  storage: FileStorage;
  presignedUrls: PresignedUrlGenerator | null;
  baseUrl: string;
  siteHostSuffix?: string;
  extractionQueue?: JobQueue<ExtractionMessage> | null;
  thumbnailQueue?: JobQueue<ThumbnailMessage> | null;
  verificationQueue?: JobQueue<VersionVerificationMessage> | null;
  archives?: ArchiveCache;
  archiveSettings: ArchiveSettings;
  /** The ledger: this session's reservation (ADR-017 §5), and blobs to adopt (§4). */
  blobRefs: BlobRefStore;
  /** `BLOB_STORAGE_ENABLED`. Off: no adoption, and no hash that a job would have to confirm. */
  blobStorage: boolean;
  storageUsage: Pick<StorageUsageStore, "admit">;
}

/**
 * Turn a session's uploaded object into a version of `asset`, which the
 * caller has just read and authorized (ADR-005).
 *
 * The upload ID is the version ID, so a repeated or concurrent completion
 * finds the version the first one wrote and answers with it. The write uses up
 * the reservation of the session's key, so a session adds its version once,
 * also after that version was deleted. The object and the session outlive any
 * other failed write, for the client to complete again; only bytes that may
 * not be kept or a deleted asset end the session. Null when there is nothing
 * to complete.
 */
export async function completeVersionUpload(
  deps: CompleteVersionUploadDeps, session: VersionUploadSession, asset: AssetMetadata,
  options: { parts?: UploadPart[]; usageScopes: string[]; blobScope: string | null },
): Promise<UploadVersionResult | null> {
  const { sessions, versions, storage, blobRefs } = deps;
  const answer = (version: AssetVersion) => versionUploadResult(version, deps.baseUrl, deps.siteHostSuffix);
  const alreadyWritten = async () => {
    const version = await versions.find(session.id);
    return version?.assetId === asset.id ? version : null;
  };

  const existing = await alreadyWritten();
  if (existing) {
    await sessions.delete(session.id);
    return answer(existing);
  }
  if (session.oversized) throw new DeclaredSizeExceededError();
  if (asset.integrity === "pending" && asset.sha256) throw new UploadUnderVerificationError(asset.id);

  const key = versionStorageKey(asset.id, session.id, session.filename);
  // After a failure: the version another completion wrote, null when no retry
  // can succeed, or the error again. No retry can when the asset is gone, or
  // the key is and there is no version: the sweep took the reservation, or a
  // completion used it and its version has been deleted since.
  const recover = async (e: unknown, derived: string[] = []) => {
    // Read before the version: one write ends the reservation and adds the version, and may land between the reads.
    const reserved = (await blobRefs.find(key))?.state === "uploading";
    const written = await alreadyWritten();
    if (written) {
      await sessions.delete(session.id);
      return answer(written);
    }
    if (!(e instanceof AssetGone) && reserved) throw e;
    await abandonVersionUpload(deps, session, derived);
    return null;
  };

  let head: Awaited<ReturnType<typeof uploadedObject>>;
  try {
    head = await uploadedObject(storage, deps.presignedUrls, session, key, options.parts);
  } catch (e) {
    return recover(e);
  }
  if (!head) return null;

  const { integrity, refusal } = await inspectUpload(storage, session, key, head, deps.blobStorage);
  if (refusal) {
    // As for a first upload: giving the key up stops any other completion, and the sweep deletes the object.
    await blobRefs.giveUp([key], session.id, urlsEnd(session));
    const faster = await alreadyWritten();
    if (faster) {
      await sessions.delete(session.id);
      return answer(faster);
    }
    await endRefusedSession(sessions, session, refusal);
    throw refusal;
  }
  // As for a first upload, before the index of a zip is written.
  try {
    await deps.storageUsage.admit(options.usageScopes, head.size, key);
  } catch (e) {
    return recover(e);
  }
  const archiveFormat = detectArchiveFormat(session.filename, deps.archiveSettings);
  const finalised = await finaliseArchive(
    { storage, archives: deps.archives },
    { root: versionRoot(asset.id, session.id), key, filename: session.filename, size: head.size, archiveFormat },
  );

  const now = Date.now();
  const { version, job } = versionRows(asset, {
    id: session.id,
    filename: session.filename,
    contentType: storedMediaType(session.contentType),
    size: head.size,
    ...integrity,
    ...(head.etag && { storeEtag: head.etag }),
    ...(head.contentEncoding && { contentEncoding: head.contentEncoding }),
    ...(head.contentEncoding && session.size && { originalSize: session.size }),
  }, archiveFormat, finalised, session.skipExtraction ?? false, now);
  const verificationJob = version.integrity === "pending" ? newVersionVerificationJob(asset, version, now) : undefined;

  // As for a first upload: a declared hash the store confirmed may name bytes
  // the scope already holds (ADR-017 §4).
  const found = deps.blobStorage && session.sha256 && version.integrity === "verified"
    ? await findAdoption({ blobRefs, storage }, options.blobScope, version, session.sha256, now)
    : null;
  const adoption = found && { ref: found.ref, retire: { key, since: urlsEnd(session) } };

  let saved: AssetVersion | undefined;
  try {
    await writeWithAdoption(blobRefs, adoption, async (a) => {
      const { generation: _, ...row } = await deps.writes.createVersion({
        version: a ? { ...version, blobKey: a.ref.key } : version,
        job, verificationJob, usageScopes: options.usageScopes,
        original: a ? { kind: "adopted", ...a, reserved: true } : { kind: "classic", key },
      });
      saved = row;
    });
  } catch (e) {
    return recover(e, writtenKeys(finalised));
  }
  const committed = saved!;

  await enqueueVersionWork(committed, job, deps);
  if (verificationJob && deps.verificationQueue) {
    try {
      await deps.verificationQueue.send(versionVerificationMessage(verificationJob, committed));
    } catch (e) {
      console.error("Failed to enqueue integrity verification:", e);
    }
  }
  await sessions.delete(session.id);
  return answer(committed);
}

/** End a session whose asset or version was deleted before these bytes arrived. The sweep deletes what it uploaded. */
export async function abandonVersionUpload(
  deps: Pick<CompleteVersionUploadDeps, "sessions" | "blobRefs" | "presignedUrls">, session: VersionUploadSession, derived: string[] = [],
): Promise<void> {
  const key = versionStorageKey(session.assetId, session.id, session.filename);
  if (session.s3UploadId) {
    // Fails for an upload that was already completed, whose object is given up below.
    await deps.presignedUrls?.abortMultipartUpload(key, session.s3UploadId)
      .catch((e: unknown) => console.warn(`Could not abort the multipart upload of ${key}:`, e));
  }
  await deps.blobRefs.giveUp([key, ...derived], session.id, urlsEnd(session));
  await deps.sessions.delete(session.id);
}

/** Until then a URL of the session can write its key again. */
function urlsEnd(session: UploadSession): number {
  return Math.max(Date.now(), session.expiresAt);
}
