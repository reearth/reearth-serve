import type { TableView } from "./views";
import type { DirectoryRefusal } from "./zip/directory";

export type Built = { ok: true; view: TableView; bytes: number } | { ok: false; reason: DirectoryRefusal };

/**
 * Concurrent cold requests for one archive share a single build, but no
 * request depends on another to finish it: a Worker drops the work of a
 * request that ended, and with it any promise that request had started. A
 * waiter that sees nothing in `waitMs` builds for itself.
 *
 * A refusal is remembered for `refusalMs`, so an unreadable archive is not
 * parsed again for every lookup. A missing original is never remembered.
 */
export interface ArchiveCache {
  load(key: string, build: () => Promise<Built>): Promise<Built>;
  evict(key: string): void;
  distrust(key: string): void;
  distrusted(key: string): boolean;
}

export interface ArchiveCacheLimits {
  maxBytes: number;
  waitMs: number;
  refusalMs: number;
}

const DEFAULT_LIMITS: ArchiveCacheLimits = { maxBytes: 48 * 1024 * 1024, waitMs: 2_000, refusalMs: 60_000 };
const MAX_REFUSALS = 1024;
const MAX_DISTRUSTED = 1024;

export function createArchiveCache(limits: Partial<ArchiveCacheLimits> = {}): ArchiveCache {
  const { maxBytes, waitMs, refusalMs } = { ...DEFAULT_LIMITS, ...limits };
  const entries = new Map<string, { view: TableView; bytes: number }>();
  const refusals = new Map<string, { reason: DirectoryRefusal; until: number }>();
  const building = new Map<string, Promise<Built>>();
  const untrusted = new Set<string>();
  let total = 0;

  const evict = (key: string) => {
    refusals.delete(key);
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    total -= entry.bytes;
  };

  const known = (key: string): Built | null => {
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      entries.set(key, hit);
      return { ok: true, ...hit };
    }
    const refusal = refusals.get(key);
    if (!refusal) return null;
    if (refusal.until > Date.now()) return { ok: false, reason: refusal.reason };
    refusals.delete(key);
    return null;
  };

  const keep = (key: string, built: Built) => {
    if (built.ok && built.view.from === "index" && untrusted.has(key)) return;
    evict(key);
    if (!built.ok) {
      if (built.reason === "missing") return;
      refusals.set(key, { reason: built.reason, until: Date.now() + refusalMs });
      for (const oldest of refusals.keys()) {
        if (refusals.size <= MAX_REFUSALS) break;
        refusals.delete(oldest);
      }
      return;
    }
    if (built.bytes > maxBytes) return;
    entries.set(key, { view: built.view, bytes: built.bytes });
    total += built.bytes;
    for (const oldest of entries.keys()) {
      if (total <= maxBytes) break;
      evict(oldest);
    }
  };

  const start = (key: string, build: () => Promise<Built>): Promise<Built> => {
    const started = build().then((built) => {
      keep(key, built);
      return built;
    });
    building.set(key, started);
    const forget = () => {
      if (building.get(key) === started) building.delete(key);
    };
    started.then(forget, forget);
    return started;
  };

  return {
    evict,
    distrust(key) {
      untrusted.delete(key);
      untrusted.add(key);
      for (const oldest of untrusted) {
        if (untrusted.size <= MAX_DISTRUSTED) break;
        untrusted.delete(oldest);
      }
      building.delete(key);
      evict(key);
    },
    distrusted: (key) => untrusted.has(key),
    async load(key, build) {
      const hit = known(key);
      if (hit) return hit;
      const pending = building.get(key);
      if (!pending) return start(key, build);
      const shared = await settledWithin(pending, waitMs);
      return shared ?? known(key) ?? start(key, build);
    },
  };
}

async function settledWithin(pending: Promise<Built>, ms: number): Promise<Built | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
