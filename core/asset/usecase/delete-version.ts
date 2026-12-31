import type { AssetVersion } from "../model";
import type { AtomicWrites, VersionStore, FileStorage } from "../repository";
import type { CleanupPendingStore } from "../../cleanup/repository";
import { deleteAllR2Objects, SubrequestBudget } from "../../cleanup/usecase";
import { assetPrefix, assetRoot, isOriginal, storageKey, versionPrefix } from "./shared";

const INLINE_DELETE_BUDGET = 50;

interface DeleteVersionOptions {
  storage?: FileStorage;
  pendingCleanup?: CleanupPendingStore;
  budget?: SubrequestBudget;
  usageScopes?: string[];
  /** See `AtomicWrites.deleteVersion`. */
  rejected?: boolean;
}

export async function deleteVersion(
  versions: VersionStore,
  writes: AtomicWrites,
  assetId: string,
  versionId: string,
  options?: DeleteVersionOptions,
): Promise<AssetVersion | null> {
  const version = await versions.find(versionId);
  if (!version || version.assetId !== assetId) return null;

  if (isOriginal(version)) return deleteOriginal(writes, version, options);

  // Row, usage counters, blob reference and the asset's active version in one
  // write. A blob is never deleted here, because another version or asset in
  // the scope may hold the same key. One that drops to zero is swept by the
  // cron after its grace period (ADR-017 §5).
  // The version's prefix is queued for cleanup in the same write, so a failure
  // below cannot leave its files behind.
  const prefix = versionPrefix(assetId, versionId);
  const queuedAt = Date.now();
  if (!(await writes.deleteVersion({ version, usageScopes: options?.usageScopes, cleanupPrefixes: [prefix], queuedAt, rejected: options?.rejected }))) return null;

  // Wipe the version's R2 prefix (archive body + any extracted files). A
  // blob is outside it.
  // Missing the storage binding means we're in a legacy test path — skip.
  if (options?.storage) {
    await deletePrefixes([prefix], queuedAt, options.storage, options);
  }

  return version;
}

/** The write recorded these prefixes, so whatever goes wrong here the cron does. */
async function deletePrefixes(prefixes: string[], queuedAt: number, storage: FileStorage, options: DeleteVersionOptions): Promise<void> {
  const budget = options.budget ?? new SubrequestBudget(INLINE_DELETE_BUDGET);
  for (const prefix of prefixes) {
    try {
      const { done } = await deleteAllR2Objects(storage, prefix, budget);
      if (done) await options.pendingCleanup?.remove([prefix], queuedAt);
    } catch (e) {
      console.warn(`deleteVersion: inline cleanup of ${prefix} failed; left to cron:`, e);
    }
  }
}

/**
 * Version 0 shares the asset's prefix with every later version, so its own
 * objects are named one by one and that prefix never is. The write records
 * them for cleanup, which finishes what the inline delete does not.
 */
async function deleteOriginal(
  writes: AtomicWrites, version: AssetVersion, options?: DeleteVersionOptions,
): Promise<AssetVersion | null> {
  const root = assetRoot(version.assetId);
  // Also when the original is a blob: the object it had before may still wait
  // for the ledger's sweep.
  const file = storageKey(version.assetId, version.filename);
  // Cleanup deletes by prefix. For a file named `v` that prefix would take in
  // every later version, so its one object is only deleted here; if that
  // fails the ledger's sweep removes it.
  const byPrefix = !`${assetPrefix(version.assetId)}v/`.startsWith(file);
  const cleanup = [`${root}/files/`, `${root}/_archive/`, `${root}/_thumbs/`, ...(byPrefix ? [file] : [])];

  const queuedAt = Date.now();
  if (!(await writes.deleteVersion({ version, usageScopes: options?.usageScopes, cleanupPrefixes: cleanup, queuedAt }))) return null;
  if (!options?.storage) return version;

  if (!byPrefix) {
    await options.storage.delete(file).catch((e: unknown) => console.error(`Failed to delete ${file}:`, e));
  }
  await deletePrefixes(cleanup, queuedAt, options.storage, options);
  return version;
}
