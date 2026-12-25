import type { AssetVersion } from "../model";
import type { AtomicWrites, VersionStore, MetadataStore, FileStorage } from "../repository";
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
  metadata: MetadataStore,
  writes: AtomicWrites,
  assetId: string,
  versionId: string,
  options?: DeleteVersionOptions,
): Promise<AssetVersion | null> {
  const version = await versions.find(versionId);
  if (!version || version.assetId !== assetId) return null;

  if (isOriginal(version)) return deleteOriginal(writes, version, options);

  // Row, usage counters and blob reference in one write. A blob is never
  // deleted here — another version or asset in the scope may hold the same
  // key — and one that drops to zero is swept by the cron after its grace
  // period (ADR-017 §5).
  // The version's prefix is queued for cleanup in the same write, so a failure
  // below cannot leave its files behind.
  const prefix = versionPrefix(assetId, versionId);
  if (!(await writes.deleteVersion({ version, usageScopes: options?.usageScopes, cleanupPrefixes: [prefix], rejected: options?.rejected }))) return null;

  // If the deleted version was the active version, reset to null (latest)
  const asset = await metadata.find(assetId);
  if (asset?.activeVersionId === versionId) {
    await metadata.update(assetId, { activeVersionId: null });
  }

  // Wipe the version's R2 prefix (archive body + any extracted files). A
  // blob is outside it.
  // Missing the storage binding means we're in a legacy test path — skip.
  if (options?.storage) {
    await deletePrefixes([prefix], options.storage, options);
  }

  return version;
}

/** The write recorded these prefixes, so whatever goes wrong here the cron does. */
async function deletePrefixes(prefixes: string[], storage: FileStorage, options: DeleteVersionOptions): Promise<void> {
  const budget = options.budget ?? new SubrequestBudget(INLINE_DELETE_BUDGET);
  const queuedBy = Date.now();
  for (const prefix of prefixes) {
    try {
      const { done } = await deleteAllR2Objects(storage, prefix, budget);
      if (done) await options.pendingCleanup?.remove(prefix, queuedBy);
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
  // for the ledger's sweep, which spares the key of a row that has no blob.
  const file = storageKey(version.assetId, version.filename);
  // Cleanup deletes by prefix. For a file named `v` that prefix would take in
  // every later version, so its one object is only deleted here; if that
  // fails it goes with the asset.
  const byPrefix = !`${assetPrefix(version.assetId)}v/`.startsWith(file);
  const cleanup = [`${root}/files/`, `${root}/_archive/`, `${root}/_thumbs/`, ...(byPrefix ? [file] : [])];

  if (!(await writes.deleteVersion({ version, usageScopes: options?.usageScopes, cleanupPrefixes: cleanup }))) return null;
  if (!options?.storage) return version;

  if (!byPrefix) {
    await options.storage.delete(file).catch((e: unknown) => console.error(`Failed to delete ${file}:`, e));
  }
  await deletePrefixes(cleanup, options.storage, options);
  return version;
}
