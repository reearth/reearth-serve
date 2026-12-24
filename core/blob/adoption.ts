/**
 * Deduplication of presigned uploads after the fact (ADR-017 §4).
 *
 * A presigned upload session always uploads to its classic per-asset key: its
 * URL names the key, so a key that depended on what the scope holds would
 * tell the uploader. Once the uploaded bytes' hash is confirmed (at
 * completion when the store vouched for it, or when the integrity job matches
 * the declaration) and the scope holds a reusable blob with that hash, the row
 * is switched to the blob ("adoption") and the classic object is retired.
 *
 * - The switch is one write: the row's `blob_key`, a reference on the blob,
 *   which must be `ready`, and a `retired` record for the classic object. If
 *   the blob is not `ready` any more the write fails as a whole and is
 *   repeated without adoption; the row stays on its classic key and nothing
 *   differs for anyone.
 * - The classic object is deleted by the sweep, never inline. A `/files` read
 *   or an extraction that resolved the classic key just before the switch
 *   keeps working, and the request that adopts does no extra store round trip
 *   that a non-adopting one does not.
 * - Responses, job rows, usage counters and the request's work are the same
 *   either way: the lookup runs for every declared upload whose hash is
 *   confirmed, and adoption only changes which statements ride in a write
 *   that happens anyway.
 * - A row's `blob_key` therefore moves at most once, classic to blob, and
 *   never back or between blobs (`ASSET_UPSERT_SQL` keeps an existing value).
 *
 * Only declared uploads are adopted: the declaration is what put the session
 * in a scope.
 */
import type { AssetMetadata } from "../asset/model";
import type { BlobAdoption } from "../asset/repository";
import type { ProjectStore } from "../project/repository";
import { classicRetirement } from "./model";
import type { BlobRefStore } from "./repository";
import { BlobUnavailableError, blobScopeFor, sharingFailure } from "./usecase";

/**
 * The adoption a confirmed upload is written with, or null when the scope
 * holds no reusable blob with `sha256` (or the row is not adoptable: it is
 * already a blob, or has no scope).
 */
export async function findAdoption(
  blobRefs: BlobRefStore,
  scope: string | null | undefined,
  row: Pick<AssetMetadata, "id" | "filename" | "createdAt" | "blobKey">,
  sha256: string,
  now = Date.now(),
): Promise<BlobAdoption | null> {
  if (!scope || row.blobKey) return null;
  const ref = await blobRefs.findReusable(scope, sha256);
  return ref && { ref, retire: classicRetirement(row, now) };
}

/** `findAdoption` for an existing asset row: its scope comes from its project or demo session. */
export async function findAdoptionForAsset(
  deps: { blobRefs: BlobRefStore; projects: ProjectStore },
  asset: AssetMetadata,
  sha256: string,
  now = Date.now(),
): Promise<BlobAdoption | null> {
  if (asset.blobKey) return null;
  const scope = await blobScopeFor(deps.projects, asset.projectId, asset.sessionId);
  return findAdoption(deps.blobRefs, scope, asset, sha256, now);
}

/**
 * Run `write` with the adoption, and once more without it if the blob is no
 * longer `ready`. Any other failure is passed on. Adoption is an optimisation
 * of storage, so losing it is never an error.
 */
export async function writeWithAdoption(
  blobRefs: BlobRefStore | undefined,
  adoption: BlobAdoption | null,
  write: (adoption: BlobAdoption | null) => Promise<void>,
): Promise<BlobAdoption | null> {
  if (!adoption || !blobRefs) {
    await write(null);
    return null;
  }
  try {
    await write(adoption);
    return adoption;
  } catch (e) {
    const failure = await sharingFailure(blobRefs, adoption.ref.key, e);
    if (!(failure instanceof BlobUnavailableError)) throw failure;
    console.warn(`blobs: ${adoption.ref.key} was swept while ${adoption.retire.key} adopted it; the row stays on its own key`);
    await write(null);
    return null;
  }
}
