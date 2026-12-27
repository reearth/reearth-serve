/**
 * Where an upload's bytes go, and how stored originals leave (ADR-017 §3, §5).
 *
 * Every key an upload writes is recorded in the ledger first, and the row
 * write that uses it checks the record in the same batch (`OriginalSource`).
 * An object is deleted only after its record has moved, in one conditional
 * statement, to a state no row write accepts. So no delete can hit bytes a row
 * uses, however late it lands. The one thing a clock decides is that a
 * reservation is refused when it reaches the database long after it was sent:
 * the sweep may have dropped its key by then.
 *
 * No answer shows the uploader a duplicate (ADR-017 §4; the time can): the whole file
 * is always sent and read, only the uploader's own scope is looked up, and a
 * duplicate saves storage, silently.
 */
import type { FileStorage, OriginalSource } from "../asset/repository";
import type { KeyValue } from "../kv/port";
import type { SubrequestBudget } from "../cleanup/usecase";
import type { ProjectStore } from "../project/repository";
import { QuotaExceeded } from "../usage/quota";
import type { BlobRefStore } from "./repository";
import { LINK_GRACE_MS } from "../asset/usecase/create-upload-session";
import { BLOB_GRACE_MS, BLOB_PREFIX, blobObjects, blobOfObject, blobScope, newBlobRef, type ClassicKey } from "./model";

/** What a direct upload needs to place its bytes. */
export interface BlobContext {
  refs: BlobRefStore;
  /** `blobScope` of the asset's project, or of the demo session. Null: stored at the classic key. */
  scope: string | null;
}

/**
 * The blob scope of an asset in `projectId`, or of a demo upload by
 * `sessionId` when there is no project. See `blobScope`; null when a demo
 * upload has no usable session ID.
 */
export async function blobScopeFor(
  projects: ProjectStore,
  projectId: string | null | undefined,
  sessionId?: string | null,
): Promise<string | null> {
  if (!projectId) return blobScope(null, sessionId);
  const project = await projects.find(projectId);
  return blobScope({ id: projectId, workspaceId: project?.workspaceId });
}

/** Where a direct upload's bytes are, or will be once it has written them. */
export type Placement = Extract<OriginalSource, { kind: "classic" | "written" | "shared" }>;

export function placementKey(placement: Placement): string {
  return placement.kind === "classic" ? placement.key : placement.ref.key;
}

/**
 * Place a direct (store-verified) upload: a blob the scope already holds, else
 * a new blob, else (nothing declared, or no scope) the asset's own key.
 *
 * A key is reserved in every case, so that the ledger is written as often for
 * bytes the scope holds as for new ones.
 */
export async function placeDirectUpload(
  { refs, scope }: BlobContext,
  sha256: string | undefined,
  classic: ClassicKey,
  now = Date.now(),
): Promise<Placement> {
  if (!sha256 || !scope) {
    await refs.reserve(classic, now);
    return { kind: "classic", key: classic.key };
  }
  const ref = newBlobRef(scope, sha256);
  await refs.reserve(ref, now);
  const held = await refs.findReusable(scope, sha256);
  return held ? { kind: "shared", ref: held, reservation: ref.key } : { kind: "written", ref };
}

/**
 * A direct upload read its body to the end without storing it and then could
 * not reference the copy it meant to share. Nothing was recorded; the route
 * answers 409 and the client uploads again.
 *
 * It takes an upload longer than `BLOB_GRACE_MS`, or a ledger that disagrees
 * with the store. The message says only that the upload must be repeated: it
 * is the one answer only a duplicate can get, so it does not name the
 * duplicate.
 */
export class BlobUnavailableError extends Error {
  constructor(readonly key: string) {
    super(BLOB_UNAVAILABLE_MESSAGE);
    this.name = "BlobUnavailableError";
  }
}

export const BLOB_UNAVAILABLE_MESSAGE =
  "The upload could not be stored because of a concurrent change; nothing was stored. Upload again";

/**
 * Why a row write that was to share a blob failed: `BlobUnavailableError` when
 * the blob is no longer `ready` or no longer shared, else the error itself. Reading the ledger
 * again tells the two apart without parsing a driver's message.
 */
export async function sharingFailure(refs: BlobRefStore, key: string, error: unknown): Promise<unknown> {
  // A quota refusal is the same for a duplicate as for new bytes (ADR-017 §4).
  if (error instanceof QuotaExceeded) return error;
  const row = await refs.find(key).catch(() => undefined);
  if (row === undefined || (row?.state === "ready" && row.sha256)) return error;
  return new BlobUnavailableError(key);
}

/**
 * Clean up after a direct upload whose store or row write failed, and return the
 * error to throw. The write may have been applied all the same (a lost response), or
 * may still be on its way, so nothing is deleted here: the keys are given up
 * in the ledger, which refuses while the row exists and stops it from
 * appearing afterwards, and the sweep deletes them.
 */
export async function abandonUpload(
  refs: BlobRefStore,
  placement: Placement,
  rowId: string,
  error: unknown,
): Promise<unknown> {
  const failure = placement.kind === "shared" ? await sharingFailure(refs, placement.ref.key, error) : error;
  const reserved = placement.kind === "shared" ? placement.reservation : placementKey(placement);
  await giveUpKeys(refs, [reserved], rowId);
  return failure;
}

/** Give up keys of a failed upload. Best effort: a reservation that stays is left to the sweep. */
export async function giveUpKeys(refs: BlobRefStore, keys: string[], rowId: string): Promise<void> {
  await refs.giveUp(keys, rowId, Date.now()).catch((e: unknown) => {
    console.error(`blobs: could not give up ${keys.join(", ")} after a failed write; a reservation is left to the sweep:`, e);
  });
}

/** Objects of each state the sweep takes at a time: at least what one cleanup run can expire. */
export const SWEEP_PER_STATE = 100;
/** How often per tick it does so while there is a backlog. */
export const SWEEP_ROUNDS = 5;
/** Subrequests of a cleanup run that only `sweepBlobs` may use: all its rounds and a page of the listing. */
export const SWEEP_RESERVE = 30;
/** `blobs/` keys listed per tick by the orphan reconciliation (ADR-017 §5). */
export const ORPHAN_PAGE_SIZE = 200;
/** Where the orphan reconciliation's listing cursor is kept between ticks. */
export const ORPHAN_CURSOR_KEY = "blob-sweep:orphan-cursor";
// Longer than a cron period; if it lapses the listing simply starts over.
const ORPHAN_CURSOR_TTL_SECONDS = 24 * 3600;

export interface BlobSweepResult {
  /** Objects nothing referenced for the grace period, deleted. */
  swept: string[];
  /** Objects in `blobs/` with no ledger row, deleted. */
  orphans: string[];
  budgetExhausted: boolean;
}

/**
 * One cleanup-cron pass over the ledger:
 *
 * 1. delete the objects nothing has referenced for `BLOB_GRACE_MS`:
 *    released blobs, retired classic objects, unused reservations;
 * 2. reconcile one page of `blobs/` against the ledger and delete objects that
 *    have no row. A key is recorded before it is written and never recorded
 *    twice, so such an object can never be used: its write landed after the
 *    sweep had dropped its row. Its age is checked only to stay clear of a
 *    ledger read that lags behind. The index of a zip goes by the record of its
 *    blob. The page cursor is kept in `cache` between
 *    ticks; losing it restarts the listing, nothing more.
 *
 * Any number of passes may overlap. A second delete of a key removes nothing,
 * because the key is never written again for another row.
 */
export async function sweepBlobs(
  deps: { blobRefs: BlobRefStore; storage: FileStorage; cache: KeyValue },
  budget: SubrequestBudget,
  now = Date.now(),
): Promise<BlobSweepResult> {
  const result: BlobSweepResult = { swept: [], orphans: [], budgetExhausted: false };
  const zeroBefore = now - BLOB_GRACE_MS;

  if (!(await sweepDue(deps, budget, zeroBefore, now, result.swept))) return { ...result, budgetExhausted: true };

  // cursor read + list + ledger lookup + cursor write
  if (!budget.canAfford(4)) return { ...result, budgetExhausted: true };
  const cursor = (await deps.cache.get(ORPHAN_CURSOR_KEY)) ?? undefined;
  const page = await deps.storage.list(BLOB_PREFIX, { limit: ORPHAN_PAGE_SIZE, cursor }).catch((e: unknown) => {
    console.error(`blobs: could not list ${BLOB_PREFIX}; objects without a record stay until a later run can:`, e);
    return null;
  });
  if (!page) {
    budget.charge(2);
    return result;
  }
  const known = await deps.blobRefs.known([...new Set(page.keys.map(blobOfObject))]);
  budget.charge(3);

  for (const key of page.keys) {
    if (known.has(blobOfObject(key))) continue;
    // head + delete, keeping one for the cursor write
    if (!budget.canAfford(3)) {
      // Resume at this page next time rather than skipping what is left of it.
      return { ...result, budgetExhausted: true };
    }
    budget.charge(2);
    try {
      const head = await deps.storage.head(key);
      if (head?.uploadedAt === undefined || head.uploadedAt > zeroBefore) continue;
      await deps.storage.delete(key);
      result.orphans.push(key);
    } catch (e) {
      console.error(`blobs: could not delete ${key}, which has no record; the listing comes back to it:`, e);
    }
  }

  if (page.cursor) await deps.cache.put(ORPHAN_CURSOR_KEY, page.cursor, { ttlSeconds: ORPHAN_CURSOR_TTL_SECONDS });
  else if (cursor) await deps.cache.delete(ORPHAN_CURSOR_KEY);
  budget.charge();
  return result;
}

const MAX_RESENT_PER_RUN = 50;
/** Calls of a cleanup run that only `deleteResent` may use: the list, a delete of all together, five one by one, and the record. */
export const RESENT_RESERVE = 8;

/**
 * Deletes what a client sent again through its link after the asset or version
 * was deleted. Nobody counts those bytes, so this does not wait for the sweep:
 * it comes an hour after the link expired, once for each key. The sweep still
 * takes what a very slow transfer brings in later. Returns how many keys are settled.
 */
export async function deleteResent(
  { blobRefs, storage }: { blobRefs: BlobRefStore; storage: FileStorage }, budget: SubrequestBudget, now = Date.now(),
): Promise<number> {
  const due = await blobRefs.listResent(now - LINK_GRACE_MS, MAX_RESENT_PER_RUN);
  budget.charge();
  if (due.length === 0 || !budget.canAfford(2)) return 0;
  const gone = await deleteObjects(storage, due, budget);
  if (gone.length === 0) return 0;
  await blobRefs.resentDeleted(gone, now);
  budget.charge();
  return gone.length;
}

/** Delete what is due, a page at a time. False when the budget ran out first. */
async function sweepDue(
  { blobRefs, storage }: { blobRefs: BlobRefStore; storage: FileStorage },
  budget: SubrequestBudget,
  zeroBefore: number,
  now: number,
  swept: string[],
): Promise<boolean> {
  const refused = new Set<string>();
  for (let round = 0; round < SWEEP_ROUNDS; round++) {
    // list + transition + delete + removal of the records
    if (!budget.canAfford(4)) return false;
    const due = (await blobRefs.listSweepable(zeroBefore, SWEEP_PER_STATE)).filter(({ key }) => !refused.has(key));
    budget.charge();
    if (due.length === 0) return true;
    const left = due.filter(({ state }) => state === "deleting").map(({ key }) => key);
    const taken = await blobRefs.markDeleting(due.filter(({ state }) => state !== "deleting").map(({ key }) => key), zeroBefore, now);
    const deleting = [...left, ...taken];
    const gone = await deleteObjects(storage, deleting, budget);
    const deleted = new Set(gone);
    const kept = deleting.filter((key) => !deleted.has(key));
    await blobRefs.finishDeleting(gone, kept, now);
    budget.charge(2);
    swept.push(...gone);
    for (const key of kept) refused.add(key);
    // Taking the key of an unfinished upload can make the index of its zip due.
    if (due.length < SWEEP_PER_STATE && !due.some(({ state }) => state === "uploading" || state === "cancelled")) return true;
  }
  return true;
}

/** Delete `keys`, with the indexes of those that are blobs, and return those that are gone. One the store refuses does not hold up the others. */
async function deleteObjects(storage: FileStorage, keys: string[], budget: SubrequestBudget): Promise<string[]> {
  if (keys.length === 0) return [];
  if (storage.deleteMany) {
    budget.charge();
    try {
      await storage.deleteMany(keys.flatMap(blobObjects));
      return keys;
    } catch (e) {
      console.warn(`blobs: deleting ${keys.length} objects together failed; trying them one by one:`, e);
    }
  }
  const gone: string[] = [];
  for (const key of keys) {
    const objects = blobObjects(key);
    // these deletes, and one for the caller's removal of the records
    if (!budget.canAfford(objects.length + 1)) break;
    budget.charge(objects.length);
    try {
      for (const object of objects) await storage.delete(object);
      gone.push(key);
    } catch (e) {
      console.error(`blobs: could not delete ${key}; the next sweep tries again:`, e);
    }
  }
  return gone;
}
