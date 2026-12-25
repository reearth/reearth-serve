import type { FileStorage } from "../asset/repository";
import { createSingleFlight } from "./single-flight";
import type { TableView } from "./views";
import type { DirectoryRefusal } from "./zip/directory";

/**
 * Why an archive cannot be read in place. `ambiguous` is a tar that is damaged
 * or that two readers could take differently, `not-indexed` a format that
 * cannot be read without an index.
 */
export type ArchiveRefusal = DirectoryRefusal | "ambiguous" | "not-indexed";

export type Built = { ok: true; view: TableView; bytes: number } | { ok: false; reason: ArchiveRefusal };

export type IndexFault = "damaged" | "unread";

/**
 * Concurrent cold requests for one archive share a single build. When the
 * request that builds has ended, one that waits on it takes over within
 * about `silenceMs`. On a Worker, `buildingBeyondRequest` keeps that rare.
 *
 * A refusal is remembered for `refusalMs`, so an unreadable archive is not
 * parsed again for every lookup. A missing original is never remembered.
 */
export interface ArchiveCache {
  /**
   * Where a view reads, for a runtime whose request storage gives up its reads
   * when the client leaves. Requests share those reads, and one cut short looks
   * like a damaged archive. Unset, the storage of the request that builds it.
   */
  readonly storage?: FileStorage;
  /** The cache that this one wraps for a single request. What outlives a request is kept by it. */
  readonly shared?: ArchiveCache;
  load(key: string, build: () => Promise<Built>): Promise<Built>;
  evict(key: string): void;
  /** A damaged index is not used again. One that storage failed to deliver is left alone for `refusalMs`. */
  distrust(key: string, because: IndexFault): void;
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
  const refusals = new Map<string, { reason: ArchiveRefusal; until: number }>();
  const untrusted = new Map<string, number>();
  const flights = createSingleFlight<string, Built>(silenceMs);
  let total = 0;

  const evict = (key: string) => {
    refusals.delete(key);
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    total -= entry.bytes;
  };

  const distrusted = (key: string): boolean => {
    const until = untrusted.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    untrusted.delete(key);
    return false;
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
    if (built.ok && built.view.from === "index" && distrusted(key)) return;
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
    distrust(key, because) {
      const reported = distrusted(key);
      if (because === "damaged") untrusted.set(key, Infinity);
      else if (!reported) untrusted.set(key, Date.now() + refusalMs);
      // Another reader of the same index reported it first, and its replacement may be in the making.
      if (reported) return;
      for (const oldest of untrusted.keys()) {
        if (untrusted.size <= MAX_DISTRUSTED) break;
        untrusted.delete(oldest);
      }
      flights.forget(key);
      evict(key);
    },
    distrusted,
    load: (key, build) =>
      flights.run(key, { known: () => known(key), work: build, keep: (built) => keep(key, built) }),
  };
}

/**
 * The same cache for one request of a runtime that drops a request's work when
 * its client leaves. A build it starts goes on, so whoever shares it is served.
 */
export function buildingBeyondRequest(cache: ArchiveCache, waitUntil: (work: Promise<unknown>) => void): ArchiveCache {
  return {
    ...cache,
    shared: cache.shared ?? cache,
    load: (key, build) =>
      cache.load(key, () => {
        const building = build();
        waitUntil(building.catch(() => {}));
        return building;
      }),
  };
}
