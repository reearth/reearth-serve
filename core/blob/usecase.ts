/**
 * Where an upload's bytes go, and how stored originals leave (ADR-017 §3, §5).
 *
 * Every key an upload writes is recorded in the ledger first, and the row
 * write that uses it checks the record in the same batch (`OriginalSource`).
 * An object is deleted only after its record has moved, in one conditional
 * statement, to a state no row write accepts. So no delete can hit bytes a row
 * uses, however late it lands, and no clock is involved.
 *
 * Deduplication is never visible to the uploader (ADR-017 §4): the whole file
 * is always sent and read, only the uploader's own scope is looked up, and a
 * duplicate saves storage, silently.
 */
import type { FileStorage, OriginalSource } from "../asset/repository";
import type { KeyValue } from "../kv/port";
import type { SubrequestBudget } from "../cleanup/usecase";
import type { ProjectStore } from "../project/repository";
import type { BlobRefStore } from "./repository";
import { BLOB_GRACE_MS, BLOB_PREFIX, blobScope, newBlobRef, type ClassicKey } from "./model";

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
 * a new blob, else (nothing declared, or no scope) the asset's own key. Unless
 * the bytes are there already, the key comes back reserved.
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
  const held = await refs.findReusable(scope, sha256);
  if (held) return { kind: "shared", ref: held };
  const ref = newBlobRef(scope, sha256);
  await refs.reserve(ref, now);
  return { kind: "written", ref };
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
 * the blob is no longer `ready`, else the error itself. Reading the ledger
 * again tells the two apart without parsing a driver's message.
 */
export async function sharingFailure(refs: BlobRefStore, key: string, error: unknown): Promise<unknown> {
  const row = await refs.find(key).catch(() => undefined);
  if (row === undefined || row?.state === "ready") return error;
  return new BlobUnavailableError(key);
}

/**
 * Clean up after a direct upload whose row write failed, and return the error
 * to throw. The write may have been applied all the same (a lost response), or
 * may still be on its way, so nothing is deleted here: the keys are given up
 * in the ledger, which refuses while the row exists and stops it from
 * appearing afterwards, and the sweep deletes them. `derived` are other
 * objects the upload wrote for the row.
 */
export async function abandonUpload(
  refs: BlobRefStore,
  placement: Placement,
  derived: string[],
  rowId: string,
  error: unknown,
): Promise<unknown> {
  const failure = placement.kind === "shared" ? await sharingFailure(refs, placement.ref.key, error) : error;
  // A shared blob gives this upload no reservation to end, so only the refusal
  // itself proves that the row is not coming.
  if (placement.kind === "shared" && !(failure instanceof BlobUnavailableError)) return failure;
  const keys = placement.kind === "shared" ? derived : [placementKey(placement), ...derived];
  if (keys.length > 0) {
    await refs.giveUp(keys, rowId, Date.now()).catch((e: unknown) => {
      console.error(`blobs: could not give up ${keys.join(", ")} after a failed write; a reservation is left to the sweep:`, e);
    });
  }
  return failure;
}

/** Objects of each state the sweep takes per tick. */
export const SWEEP_PER_STATE = 25;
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
 *    ledger read that lags behind. The page cursor is kept in `cache` between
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

  if (!budget.canAfford(1)) return { ...result, budgetExhausted: true };
  const due = await deps.blobRefs.listSweepable(zeroBefore, SWEEP_PER_STATE);
  budget.charge();

  for (const key of due) {
    // transition + delete + row removal, plus a find for a key an earlier sweep left
    if (!budget.canAfford(4)) return { ...result, budgetExhausted: true };
    let deleting = await deps.blobRefs.markDeleting(key, zeroBefore, now);
    budget.charge();
    if (!deleting) {
      deleting = (await deps.blobRefs.find(key))?.state === "deleting";
      budget.charge();
    }
    if (!deleting) continue;
    await deps.storage.delete(key);
    await deps.blobRefs.removeDeleted(key);
    budget.charge(2);
    result.swept.push(key);
  }

  // cursor read + list + ledger lookup + cursor write
  if (!budget.canAfford(4)) return { ...result, budgetExhausted: true };
  const cursor = (await deps.cache.get(ORPHAN_CURSOR_KEY)) ?? undefined;
  const page = await deps.storage.list(BLOB_PREFIX, { limit: ORPHAN_PAGE_SIZE, cursor });
  const known = await deps.blobRefs.existing(page.keys);
  budget.charge(3);

  for (const key of page.keys) {
    if (known.has(key)) continue;
    // head + delete, keeping one for the cursor write
    if (!budget.canAfford(3)) {
      // Resume at this page next time rather than skipping what is left of it.
      return { ...result, budgetExhausted: true };
    }
    const head = await deps.storage.head(key);
    budget.charge();
    if (head?.uploadedAt === undefined || head.uploadedAt > zeroBefore) continue;
    await deps.storage.delete(key);
    budget.charge();
    result.orphans.push(key);
  }

  if (page.cursor) await deps.cache.put(ORPHAN_CURSOR_KEY, page.cursor, { ttlSeconds: ORPHAN_CURSOR_TTL_SECONDS });
  else if (cursor) await deps.cache.delete(ORPHAN_CURSOR_KEY);
  budget.charge();
  return result;
}
