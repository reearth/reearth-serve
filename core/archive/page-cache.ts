import { createSingleFlight } from "./single-flight";

const PAGE_SILENCE_MS = 2_000;

export interface PageCacheOptions<T> {
  /** `page`, and as many of the ones after it up to `last` as one read gives. */
  load: (page: number, last: number) => Promise<[T, ...T[]]>;
  bytesOf: (page: number) => number;
  /** The page read last is kept even when it alone is larger. */
  maxBytes: number;
}

/**
 * Pages of an index by number, the least recently used let go first. A caller
 * that goes on to later pages names the last it wants, and holds on to what it
 * gets: with others reading elsewhere, a page may be let go before its turn.
 */
export function createPageCache<T extends object>({ load, bytesOf, maxBytes }: PageCacheOptions<T>): (page: number, last?: number) => Promise<[T, ...T[]]> {
  const single = createSingleFlight<number, [T, ...T[]]>(PAGE_SILENCE_MS);
  // Apart, so that who wants one page never waits for the read of many, nor fails with it.
  const runs = createSingleFlight<number, [T, ...T[]]>(PAGE_SILENCE_MS);
  const loaded = new Map<number, T>();
  let held = 0;

  const known = (page: number): [T] | null => {
    const hit = loaded.get(page);
    if (!hit) return null;
    loaded.delete(page);
    loaded.set(page, hit);
    return [hit];
  };
  const keep = (page: number, read: T) => {
    if (!loaded.delete(page)) held += bytesOf(page);
    loaded.set(page, read);
    for (const oldest of loaded.keys()) {
      if (held <= maxBytes || oldest === page) break;
      loaded.delete(oldest);
      held -= bytesOf(oldest);
    }
  };
  return (page, last = page) => (last > page ? runs : single).run(page, {
    known: () => known(page),
    work: () => load(page, last),
    keep: (read) => read.forEach((one, i) => keep(page + i, one)),
  });
}
