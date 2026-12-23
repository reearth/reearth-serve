import { createSingleFlight } from "./single-flight";
import type { TableView } from "./views";
import type { DirectoryRefusal } from "./zip/directory";

export type Built = { ok: true; view: TableView; bytes: number } | { ok: false; reason: DirectoryRefusal };

/**
 * Concurrent cold requests for one archive share a single build. A build that
 * reports nothing for `silenceMs` is taken over by a request that waits on it.
 *
 * A refusal is remembered for `refusalMs`, so an unreadable archive is not
 * parsed again for every lookup. A missing original is never remembered.
 */
export interface ArchiveCache {
  load(key: string, build: (alive: () => void) => Promise<Built>): Promise<Built>;
  evict(key: string): void;
  distrust(key: string): void;
  distrusted(key: string): boolean;
}

export interface ArchiveCacheLimits {
  maxBytes: number;
  silenceMs: number;
  refusalMs: number;
}

const DEFAULT_LIMITS: ArchiveCacheLimits = { maxBytes: 48 * 1024 * 1024, silenceMs: 2_000, refusalMs: 60_000 };
const MAX_REFUSALS = 1024;
const MAX_DISTRUSTED = 1024;

export function createArchiveCache(limits: Partial<ArchiveCacheLimits> = {}): ArchiveCache {
  const { maxBytes, silenceMs, refusalMs } = { ...DEFAULT_LIMITS, ...limits };
  const entries = new Map<string, { view: TableView; bytes: number }>();
  const refusals = new Map<string, { reason: DirectoryRefusal; until: number }>();
  const untrusted = new Set<string>();
  const flights = createSingleFlight<string, Built>(silenceMs);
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

  return {
    evict,
    distrust(key) {
      untrusted.delete(key);
      untrusted.add(key);
      for (const oldest of untrusted) {
        if (untrusted.size <= MAX_DISTRUSTED) break;
        untrusted.delete(oldest);
      }
      flights.forget(key);
      evict(key);
    },
    distrusted: (key) => untrusted.has(key),
    load: (key, build) =>
      flights.run(key, () => known(key), async (alive) => {
        const built = await build(alive);
        keep(key, built);
        return built;
      }),
  };
}
