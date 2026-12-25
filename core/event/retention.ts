import type { EventRetention } from "./settings";

const BATCH = 500;
/** Per run and table, so one run stays within what a scheduled Worker may do. The next run goes on. */
const MAX_BATCHES = 100;

export interface EventExpiryStore {
  /** Whether an event exporter works on this database. It then decides alone what leaves it. */
  hasExporter(): Promise<boolean>;
  /** Deletes up to `limit` events older than `before`, never one with an open delivery. Answers how many. */
  deleteEventsBefore(before: number, limit: number): Promise<number>;
  /** Deletes up to `limit` actor IDs last used before `before`. Answers how many. */
  deleteActorsUnusedSince(before: number, limit: number): Promise<number>;
}

const expiryCutoff = (now: number, settings: EventRetention) => now - settings.liveMs - settings.archiveMs;

/** Without a warehouse the live database keeps every event for the whole period. With one this does nothing. */
export async function expireEvents(
  store: EventExpiryStore, now: number, settings: EventRetention,
): Promise<{ events: number; actors: number }> {
  if (await store.hasExporter()) return { events: 0, actors: 0 };
  const before = expiryCutoff(now, settings);
  return {
    events: await inBatches((limit) => store.deleteEventsBefore(before, limit)),
    actors: await expireActors(store, now, settings),
  };
}

/** An actor ID is of no use once its last event has left the warehouse as well. */
export function expireActors(
  store: Pick<EventExpiryStore, "deleteActorsUnusedSince">, now: number, settings: EventRetention,
): Promise<number> {
  return inBatches((limit) => store.deleteActorsUnusedSince(expiryCutoff(now, settings), limit));
}

/** The first day of the month that is still partly inside the period. Every month before it is wholly outside. */
export function firstKeptMonth(now: number, settings: EventRetention): string {
  return `${new Date(expiryCutoff(now, settings)).toISOString().slice(0, 7)}-01`;
}

async function inBatches(run: (limit: number) => Promise<number>): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const deleted = await run(BATCH);
    total += deleted;
    if (deleted < BATCH) break;
  }
  return total;
}
