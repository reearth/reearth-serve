import type { AssetMetadata } from "../asset/model";
import { AssetStillNeeded, type AtomicWrites, type FileStorage, type MetadataStore } from "../asset/repository";
import { assetPrefix, usageScopes, usageScopesFor } from "../asset/usecase/shared";
import type { JobStore } from "../job/repository";
import type { Project } from "../project/model";
import type { ProjectStore } from "../project/repository";
import type { CleanupPendingStore, PendingCleanup } from "./repository";

export interface CleanupResult {
  deletedAssets: string[];
  /** True if we bailed mid-run because the subrequest budget ran low. */
  budgetExhausted: boolean;
  /** What went wrong with single assets. Each is logged, and a later run goes on with what is left. */
  failures: unknown[];
}

/**
 * Tracks the remaining Cloudflare Workers subrequest budget for a single
 * scheduled invocation. The scheduled handler caps at 1000 subrequests
 * total, and one expired asset with a tile-pyramid extraction can easily
 * eat all of it (list + deleteMany per 1000 R2 keys). When we blow past
 * the budget, the runtime aborts mid-loop and the steps after it never
 * run. Budget tracking lets us stop early, leave the prefix in
 * `cleanup_pending`, and let the next cron tick pick up where we left off:
 * R2 list() returns fewer keys each pass as deletions complete.
 */
export class SubrequestBudget {
  private used = 0;
  private held = 0;
  constructor(public readonly cap: number) {}
  charge(n: number = 1): void { this.used += n; }
  canAfford(n: number): boolean { return this.used + this.held + n <= this.cap; }
  /** Keep `n` back from every step until `release`, for one that runs later. */
  hold(n: number): void { this.held = n; }
  release(): void { this.held = 0; }
  get remaining(): number { return Math.max(0, this.cap - this.used - this.held); }
  get spent(): number { return this.used; }
}

/**
 * How many expired assets go in one write. The database serves nobody else
 * while it runs that write, and one asset that has to stay makes the whole
 * group go one by one. More would save little: at 20, the store takes more
 * calls than the database.
 */
const ASSETS_PER_WRITE = 20;

// Reread, project, rows, job, one cycle of list and delete, removal of the prefix.
const CALLS_PER_ASSET = 7;

/**
 * What the objects of one prefix may take while others wait: at 1,000 objects
 * for two calls, up to 10,000 of them.
 */
const CALLS_PER_PREFIX = 20;

/** The rule of the `listExpired` query; an `expiresAt` of 0 never expires. */
function isExpired({ expiresAt }: Pick<AssetMetadata, "expiresAt">, now: number): boolean {
  return expiresAt > 0 && expiresAt < now;
}

/**
 * Deletes expired assets: their files, rows and jobs. The asset rows say what
 * has expired. A listing of the store must never decide it, because an upload
 * that is still running has files and no row.
 */
export async function cleanupExpiredAssets(
  metadata: MetadataStore & { listExpired?: (now: number, limit: number) => Promise<import("../asset/model").AssetMetadata[]> },
  storage: FileStorage,
  jobs: JobStore,
  { writes, projects, pendingCleanup }: {
    writes: Pick<AtomicWrites, "deleteAsset" | "deleteExpiredAssets">; projects: Pick<ProjectStore, "find" | "findMany">; pendingCleanup: Pick<CleanupPendingStore, "remove">;
  },
  options?: {
    maxAssets?: number;
    budget?: SubrequestBudget;
  },
): Promise<CleanupResult> {
  const maxAssets = options?.maxAssets ?? 100;
  // Default cap leaves headroom for the listExpired call itself and the
  // concurrent retriggerPendingJobs path in the scheduled handler.
  const budget = options?.budget ?? new SubrequestBudget(700);
  const deletedAssets: string[] = [];
  const failures: unknown[] = [];
  let budgetExhausted = false;

  if (metadata.listExpired) {
    const tried = new Set<string>();
    while (tried.size < maxAssets) {
      // No more than one by one, so that the queue does not fill with files that this run has no calls for.
      const size = Math.min(ASSETS_PER_WRITE, maxAssets - tried.size, Math.floor((budget.remaining - 1) / CALLS_PER_ASSET));
      if (size < 1) {
        budgetExhausted = true;
        break;
      }
      // Those that an earlier group could not delete may be listed again.
      const limit = size + tried.size - deletedAssets.length;
      budget.charge();
      const listed = await metadata.listExpired(Date.now(), limit);
      const group = listed.filter(({ id }) => !tried.has(id)).slice(0, size);
      for (const { id } of group) tried.add(id);

      if (group.length < 2 || !(await deleteTogether(group))) {
        for (const { id } of group) {
          if (!budget.canAfford(CALLS_PER_ASSET)) {
            budgetExhausted = true;
            break;
          }
          await deleteAlone(id);
        }
      }
      if (listed.length < limit) break;
    }
  }

  return { deletedAssets, budgetExhausted, failures };

  // In both, the rows go first, with the prefix queued in the same write: an
  // asset is never left without its files, and one whose files the store
  // refuses does not come back among the expired assets. The site hosts this
  // releases need no settling here: `releaseOutstandingCertificates` runs later
  // in the same tick, and cached names expire within a minute.

  /**
   * False when the write failed. Its answer can also have been lost: `deleteAlone`
   * then finds no asset, and the queue has the files.
   */
  async function deleteTogether(assets: AssetMetadata[]): Promise<boolean> {
    let queuedAt: number;
    try {
      const projectIds = [...new Set(assets.flatMap(({ projectId }) => projectId ?? []))];
      const found = new Map<string, Project>();
      if (projectIds.length > 0) {
        budget.charge();
        for (const project of await projects.findMany(projectIds)) found.set(project.id, project);
      }
      budget.charge();
      queuedAt = Date.now();
      deletedAssets.push(...await writes.deleteExpiredAssets({
        assets: assets.map((asset) => ({
          asset, cleanupPrefix: assetPrefix(asset.id),
          usageScopes: usageScopes(asset.projectId ? found.get(asset.projectId) ?? { id: asset.projectId } : null),
        })),
        at: queuedAt,
      }));
    } catch (e) {
      console.warn(`Cleanup: ${assets.length} expired assets could not be deleted in one write, so each gets its own:`, e);
      return false;
    }
    const ids = assets.map(({ id }) => id);

    try {
      budget.charge();
      await jobs.deleteEnded(ids);
    } catch (e) {
      console.error(`Cleanup: the jobs of ${ids.length} expired assets could not be deleted, and stay:`, e);
      failures.push(e);
    }
    try {
      const { emptied, done } = await emptyTogether(storage, ids.map(assetPrefix), budget, failures);
      if (!done) budgetExhausted = true;
      if (emptied.length === 0) return true;
      budget.charge();
      await pendingCleanup.remove(emptied, queuedAt);
    } catch (e) {
      console.error(`Cleanup: a step after the deletion of ${ids.length} expired assets failed, and a later run goes on with what is left:`, e);
      failures.push(e);
    }
    return true;
  }

  async function deleteAlone(id: string): Promise<void> {
    try {
      // The owner may have extended the asset, or deleted it, since it was
      // listed: earlier assets in this run can take a while to empty.
      const asset = await metadata.find(id);
      budget.charge();
      if (!asset) {
        // A group whose answer was lost did not get to its jobs.
        await jobs.deleteEnded([id]);
        budget.charge();
        return;
      }
      if (!isExpired(asset, Date.now())) return;

      const prefix = assetPrefix(asset.id);
      const usageScopes = await usageScopesFor(projects, asset.projectId);
      if (asset.projectId) budget.charge();
      const queuedAt = Date.now();
      budget.charge();
      await writes.deleteAsset({ asset, usageScopes, cleanupPrefix: prefix, queuedAt, ifExpiredAt: queuedAt });
      deletedAssets.push(asset.id);

      await jobs.delete(asset.id);
      budget.charge();

      // The drain goes on with a prefix that is not empty by then.
      const r2Result = await deleteAllR2Objects(storage, prefix, budget, Math.min(CALLS_PER_PREFIX, budget.remaining - 1));
      if (!r2Result.done) {
        budgetExhausted = true;
        return;
      }
      await pendingCleanup.remove([prefix], queuedAt);
      budget.charge();
    } catch (e) {
      budget.charge();
      // Extended, or a new version of it started to extract, since it was read.
      if (e instanceof AssetStillNeeded) return;
      // The next asset may work: a store can refuse one prefix only.
      console.error(`Cleanup: deleting expired asset ${id} failed, and a later run goes on with what is left:`, e);
      failures.push(e);
    }
  }
}

/**
 * Empties several prefixes, with one delete for the files of as many as fit in
 * it. `emptied` are those without files now. The others stay queued: the store
 * refused to list them or to delete a file next to theirs, or, when not `done`,
 * they have more files than the budget pays for. The caller has two calls for
 * each prefix and two more, of which one is kept for the removal of the prefixes.
 */
async function emptyTogether(
  storage: FileStorage, prefixes: string[], budget: SubrequestBudget, failures: unknown[],
): Promise<{ emptied: string[]; done: boolean }> {
  const emptied: string[] = [];
  let done = true;
  const attempt = async (what: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      console.error(`Cleanup: could not empty ${what}, and a later run tries it again:`, e);
      failures.push(e);
    }
  };

  let keys: string[] = [];
  let listed: string[] = [];
  const deleteListed = async () => {
    const [batch, complete] = [keys, listed];
    [keys, listed] = [[], []];
    await attempt(`the prefixes of ${batch.length} files`, async () => {
      if (batch.length > 0) {
        budget.charge();
        await storage.deleteMany!(batch);
      }
      emptied.push(...complete);
    });
  };

  // Those with more files than one page, or all when the store deletes files one by one.
  const large = storage.deleteMany ? [] : prefixes;
  for (const prefix of storage.deleteMany ? prefixes : []) {
    await attempt(prefix, async () => {
      budget.charge();
      const page = await storage.list(prefix, { limit: 1000 });
      if (keys.length + page.keys.length > 1000) await deleteListed();
      keys.push(...page.keys);
      (page.cursor ? large : listed).push(prefix);
    });
  }
  await deleteListed();
  for (const prefix of large) {
    await attempt(prefix, async () => {
      const calls = Math.min(CALLS_PER_PREFIX, budget.remaining - 1);
      const result = await deleteAllR2Objects(storage, prefix, budget, calls).catch((e: unknown) => {
        budget.charge();
        throw e;
      });
      if (result.done) emptied.push(prefix);
      else done = false;
    });
  }
  return { emptied, done };
}

/**
 * Drain the `cleanup_pending` table — R2 prefixes that DELETE handlers
 * couldn't finish inline (e.g. archive assets with huge extracted trees).
 * Runs under the same subrequest budget as the main cleanup loop.
 *
 * Every prefix gets a few calls first, so that a very large one does not hold
 * up those behind it. What is left of the budget goes to the large ones, and
 * one that is still not empty moves to the back of the queue.
 */
export async function drainPendingCleanups(
  storage: FileStorage,
  pending: CleanupPendingStore,
  budget: SubrequestBudget,
  options?: { maxPrefixes?: number },
): Promise<{ drainedPrefixes: string[]; budgetExhausted: boolean; failures: unknown[] }> {
  const maxPrefixes = options?.maxPrefixes ?? 50;
  const drainedPrefixes: string[] = [];
  const failures: unknown[] = [];

  if (!budget.canAfford(1)) return { drainedPrefixes, budgetExhausted: true, failures };
  const entries = await pending.list(maxPrefixes);
  budget.charge();

  /** False when objects are left that more calls could delete. */
  const empty = async ({ prefix, createdAt }: PendingCleanup, maxCalls: number): Promise<boolean> => {
    try {
      if (!(await deleteAllR2Objects(storage, prefix, budget, maxCalls)).done) return false;
    } catch (e) {
      // To the back of the queue, so that a prefix the store refuses does not
      // hold up the others.
      console.error(`Cleanup: could not empty ${prefix}, and a later run tries it again:`, e);
      failures.push(e);
      await pending.add(prefix);
      budget.charge(2);
      return true;
    }
    await pending.remove([prefix], createdAt);
    budget.charge();
    drainedPrefixes.push(prefix);
    return true;
  };

  const large: PendingCleanup[] = [];
  let budgetExhausted = false;
  for (const entry of entries) {
    // One list cycle and the removal of the entry, and as many moves to the
    // back as there are large ones. No prefix may use up the calls for those.
    if (!budget.canAfford(3 + large.length)) {
      budgetExhausted = true;
      break;
    }
    if (!await empty(entry, Math.min(CALLS_PER_PREFIX, budget.remaining - large.length - 1))) large.push(entry);
  }
  for (const [i, entry] of large.entries()) {
    if (await empty(entry, budget.remaining - (large.length - i))) continue;
    budgetExhausted = true;
    await pending.add(entry.prefix);
    budget.charge();
  }

  return { drainedPrefixes, budgetExhausted, failures };
}

/**
 * Delete all R2 objects under a prefix, respecting the subrequest budget.
 *
 * Uses batch delete (up to 1000 keys per call) when supported. Returns
 * `done: false` as soon as the remaining budget, or what `maxCalls` leaves of
 * it, cannot fund another full list+deleteMany cycle; the prefix then stays in
 * `cleanup_pending` and is picked up again on the next cron tick.
 */
export async function deleteAllR2Objects(
  storage: FileStorage,
  prefix: string,
  budget: SubrequestBudget,
  maxCalls = Infinity,
): Promise<{ done: boolean }> {
  const end = budget.spent + maxCalls;
  const affords = (n: number) => budget.canAfford(n) && budget.spent + n <= end;
  let cursor: string | undefined;

  do {
    if (!affords(2)) return { done: false };

    const batch = await storage.list(prefix, { limit: 1000, cursor });
    budget.charge();

    if (batch.keys.length > 0) {
      if (storage.deleteMany) {
        await storage.deleteMany(batch.keys);
        budget.charge();
      } else {
        // Per-key delete is pathological for big prefixes; only proceed if
        // we have budget for all of them, otherwise yield to the next tick.
        if (!affords(batch.keys.length)) return { done: false };
        for (const key of batch.keys) {
          await storage.delete(key);
          budget.charge();
        }
      }
    }

    cursor = batch.cursor;
  } while (cursor);
  return { done: true };
}

if (import.meta.vitest) {
  const { test, expect, vi } = import.meta.vitest;

  function mockMetadata(existing: Set<string>): MetadataStore & { listExpired: (now: number, limit: number) => Promise<import("../asset/model").AssetMetadata[]> } {
    const assets = new Map<string, import("../asset/model").AssetMetadata>();
    for (const id of existing) {
      assets.set(id, { id, filename: `${id}.bin`, contentType: "application/octet-stream", size: 100, createdAt: Date.now(), expiresAt: Date.now() + 3600000 } as import("../asset/model").AssetMetadata);
    }
    return {
      save: vi.fn(),
      find: vi.fn(async (id: string) => assets.get(id) ?? null),
      update: vi.fn(async () => true),
      updateExtraction: vi.fn(async () => {}),
      delete: vi.fn(async (id: string) => { assets.delete(id); }),
      list: vi.fn(async () => ({ items: [], cursor: undefined })),
      findProtection: vi.fn(async () => null),
      setProtection: vi.fn(async () => {}),
      setAccessIfStill: vi.fn(async () => false),
      listExpired: vi.fn(async (_now: number, _limit: number) => []),
    };
  }

  function mockMetadataWithExpired(
    existing: Set<string>,
    expired: import("../asset/model").AssetMetadata[],
  ): MetadataStore & { listExpired: (now: number, limit: number) => Promise<import("../asset/model").AssetMetadata[]> } {
    const base = mockMetadata(existing);
    base.listExpired = vi.fn(async () => expired);
    base.find = vi.fn(async (id: string) => expired.find((asset) => asset.id === id) ?? null);
    return base;
  }

  function mockStorage(keys: string[]): FileStorage {
    const remaining = new Set(keys);
    return {
      put: vi.fn(),
      digest: vi.fn(),
      get: vi.fn(async () => null),
      head: vi.fn(async () => null),
      delete: vi.fn(async (key: string) => { remaining.delete(key); }),
      list: vi.fn(async (prefix: string) => ({
        keys: [...remaining].filter((k) => k.startsWith(prefix)),
        cursor: undefined,
      })),
    };
  }

  function mockRows() {
    return {
      writes: { deleteAsset: vi.fn(async () => ({ releasedSiteHosts: [], queuedAt: 0 })), deleteExpiredAssets: vi.fn(async () => []) },
      projects: { find: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      pendingCleanup: { remove: vi.fn(async () => {}) },
    };
  }

  function mockJobs(existing: Set<string>): import("../job/repository").JobStore {
    return {
      save: vi.fn(),
      replace: vi.fn(async () => true),
      find: vi.fn(async (id: string) => existing.has(id) ? { id } as any : null),
      findForAsset: vi.fn(async () => null),
      delete: vi.fn(async (id: string) => { existing.delete(id); }),
      deleteEnded: vi.fn(async () => {}),
      list: vi.fn(async () => ({ items: [], cursor: undefined })),
    };
  }

  test("cleanupExpiredAssets deletes expired assets via D1 listExpired", async () => {
    const expiredAsset = {
      id: "expired-id", filename: "file.zip", contentType: "application/zip",
      size: 100, createdAt: 1000, expiresAt: 500,
    } as import("../asset/model").AssetMetadata;

    const md = mockMetadataWithExpired(new Set(["alive-id"]), [expiredAsset]);
    const st = mockStorage([
      "assets/expired-id/file.zip",
      "assets/expired-id/files/data.json",
    ]);
    const jb = mockJobs(new Set(["expired-id"]));
    const rows = mockRows();

    const result = await cleanupExpiredAssets(md, st, jb, rows);

    expect(result.deletedAssets).toEqual(["expired-id"]);
    expect(jb.delete).toHaveBeenCalledWith("expired-id");
    expect(rows.writes.deleteAsset).toHaveBeenCalledWith(expect.objectContaining({ asset: expiredAsset, usageScopes: ["anonymous"] }));
    expect(st.delete).toHaveBeenCalledWith("assets/expired-id/file.zip");
    expect(st.delete).toHaveBeenCalledWith("assets/expired-id/files/data.json");
  });

  test("cleanupExpiredAssets returns empty when nothing expired", async () => {
    const md = mockMetadataWithExpired(new Set(["alive-id"]), []);
    const st = mockStorage(["assets/alive-id/file.txt"]);
    const jb = mockJobs(new Set());
    const rows = mockRows();

    const result = await cleanupExpiredAssets(md, st, jb, rows);

    expect(result.deletedAssets).toEqual([]);
    expect(st.delete).not.toHaveBeenCalled();
  });

  test("SubrequestBudget charge and canAfford", () => {
    const b = new SubrequestBudget(10);
    expect(b.canAfford(10)).toBe(true);
    expect(b.canAfford(11)).toBe(false);
    b.charge(3);
    expect(b.remaining).toBe(7);
    expect(b.canAfford(7)).toBe(true);
    expect(b.canAfford(8)).toBe(false);
  });

  test("cleanupExpiredAssets leaves the prefix queued when the budget runs out inside it", async () => {
    const expiredAsset = {
      id: "big-archive", filename: "tiles.zip", contentType: "application/zip",
      size: 100, createdAt: 1000, expiresAt: 500,
    } as import("../asset/model").AssetMetadata;

    // Mock storage whose list() returns one page at a time with keys and
    // a cursor, so cleanup will keep looping until budget runs out. Four
    // pages means we need 4 list+deleteMany cycles (8 subreqs) on top of the
    // row delete and its lookups, not fundable with a 10-subreq budget.
    const pages = [
      { keys: Array.from({ length: 1000 }, (_, i) => `assets/big-archive/tile-${i}.pbf`), cursor: "c1" },
      { keys: Array.from({ length: 1000 }, (_, i) => `assets/big-archive/tile-${1000 + i}.pbf`), cursor: "c2" },
      { keys: Array.from({ length: 1000 }, (_, i) => `assets/big-archive/tile-${2000 + i}.pbf`), cursor: "c3" },
      { keys: Array.from({ length: 1000 }, (_, i) => `assets/big-archive/tile-${3000 + i}.pbf`), cursor: undefined as string | undefined },
    ];
    let pageIdx = 0;
    const storage: FileStorage = {
      put: vi.fn(),
      digest: vi.fn(),
      get: vi.fn(async () => null),
      head: vi.fn(async () => null),
      delete: vi.fn(async () => {}),
      deleteMany: vi.fn(async () => {}),
      list: vi.fn(async () => pages[pageIdx++] ?? { keys: [], cursor: undefined }),
    };

    const md = mockMetadataWithExpired(new Set(), [expiredAsset]);
    const jb = mockJobs(new Set());
    const rows = mockRows();

    const budget = new SubrequestBudget(10);
    const result = await cleanupExpiredAssets(md, storage, jb, rows, { budget });

    expect(result.budgetExhausted).toBe(true);
    // The rows went first and queued the prefix, which the drain takes from here.
    expect(rows.writes.deleteAsset).toHaveBeenCalledWith(expect.objectContaining({ cleanupPrefix: "assets/big-archive/" }));
    expect(rows.pendingCleanup.remove).not.toHaveBeenCalled();
    expect(storage.deleteMany).toHaveBeenCalled();
  });

  test("cleanupExpiredAssets completes when budget is generous", async () => {
    const expiredAsset = {
      id: "small-archive", filename: "x.zip", contentType: "application/zip",
      size: 10, createdAt: 1, expiresAt: 2,
    } as import("../asset/model").AssetMetadata;

    const md = mockMetadataWithExpired(new Set(), [expiredAsset]);
    const st = mockStorage(["assets/small-archive/x.zip"]);
    const jb = mockJobs(new Set());
    const rows = mockRows();

    const result = await cleanupExpiredAssets(md, st, jb, rows, {
      budget: new SubrequestBudget(100),
    });

    expect(result.budgetExhausted).toBe(false);
    expect(result.deletedAssets).toEqual(["small-archive"]);
    expect(rows.writes.deleteAsset).toHaveBeenCalledWith(expect.objectContaining({ asset: expiredAsset, usageScopes: ["anonymous"] }));
  });
}
