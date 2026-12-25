import { createSingleFlight } from "./single-flight";

const PAGE_SILENCE_MS = 2_000;

export interface PageCacheOptions<T> {
  load: (page: number) => Promise<T>;
  bytesOf: (page: number) => number;
  /** The page read last is kept even when it alone is larger. */
  maxBytes: number;
}

/** Pages of an index by number, the least recently used let go first. */
export function createPageCache<T extends object>({ load, bytesOf, maxBytes }: PageCacheOptions<T>): (page: number) => Promise<T> {
  const reads = createSingleFlight<number, T>(PAGE_SILENCE_MS);
  const loaded = new Map<number, T>();
  let held = 0;

  const known = (page: number) => {
    const hit = loaded.get(page);
    if (!hit) return null;
    loaded.delete(page);
    loaded.set(page, hit);
    return hit;
  };
  const keep = (page: number, read: T) => {
    if (!loaded.has(page)) held += bytesOf(page);
    loaded.set(page, read);
    for (const oldest of loaded.keys()) {
      if (held <= maxBytes || oldest === page) break;
      loaded.delete(oldest);
      held -= bytesOf(oldest);
    }
  };
  return (page) => reads.run(page, { known: () => known(page), work: () => load(page), keep: (read) => keep(page, read) });
}
