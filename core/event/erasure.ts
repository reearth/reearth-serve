import type { EraseEventsBody } from "../../shared/events";
import type { EraseTarget, ErasureEntry, ErasureList, ErasureSubject } from "./archive";

const DAY_MS = 24 * 60 * 60_000;
/** Longer than the 30 days a D1 restore reaches back. */
const KEEP_AFTER_LAST_CHANGE_MS = 35 * DAY_MS;
/** A write that commits during an erasure can add rows to it. Each pass takes what is there. */
const MAX_PASSES = 5;

type PersonSubject = Extract<ErasureSubject, { kind: "person" }>;

/** The live database's side of an erasure. */
export interface ErasureStore {
  /** Whether an event exporter works on this database, so that a warehouse holds events too. */
  hasExporter(): Promise<boolean>;
  /** Everything that ties this user to an event. Null when nothing does. */
  findPerson(userId: string): Promise<PersonSubject | null>;
  /** The IDs of the entries for which `apply` would change a row. */
  withWork(entries: readonly ErasureEntry[]): Promise<Set<string>>;
  /** `complete` is false when a large project needs another call. */
  apply(entry: ErasureEntry): Promise<{ changed: number; complete: boolean }>;
}

export type ErasureOutcome = {
  /** Rows changed in the live database. */
  changed: number;
  /** False: send the same request again, or let the daily job finish it when a warehouse is set up. */
  complete: boolean;
};

const newEntry = (subject: ErasureSubject, now: number): ErasureEntry =>
  ({ id: crypto.randomUUID(), requestedAt: now, subject, lastChangeAt: null });

/** Writes the request to the list, if there is one, before it changes anything. */
export async function erase(
  deps: { store: ErasureStore; list: ErasureList | null },
  request: EraseEventsBody,
  now: number,
): Promise<ErasureOutcome> {
  const { store, list } = deps;
  if ("projectId" in request) {
    const entry = newEntry({ kind: "project", projectId: request.projectId }, now);
    await list?.put(entry);
    return store.apply(entry);
  }
  let changed = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const subject = await store.findPerson(request.userId);
    if (!subject) return { changed, complete: true };
    const entry = newEntry(subject, now);
    await list?.put(entry);
    changed += (await store.apply(entry)).changed;
  }
  return { changed, complete: await store.findPerson(request.userId) === null };
}

/** Repeats the whole list on the live database, and answers what the warehouse has to delete. */
export async function reapplyErasures(store: ErasureStore, list: ErasureList): Promise<EraseTarget[]> {
  const { entries } = await list.list();
  const open = await store.withWork(entries);
  for (const entry of entries) {
    if (!open.has(entry.id)) continue;
    await list.put({ ...entry, lastChangeAt: null });
    await store.apply(entry);
  }
  return entries.flatMap(({ id, requestedAt, subject }) =>
    subject.kind === "project" ? [{ id, until: requestedAt, projectId: subject.projectId }] : []);
}

/**
 * Records a run that reached both stores, and drops the entries no restore can
 * bring back. `deleted` has the warehouse's count for each target; the
 * warehouse never holds anything of a person's entry. Answers whether every
 * entry is settled.
 */
export async function settleErasures(
  store: ErasureStore, list: ErasureList, deleted: Record<string, number>, now: number,
): Promise<boolean> {
  const { entries, unreadable } = await list.list();
  const open = await store.withWork(entries);
  let settled = unreadable === 0;
  for (const entry of entries) {
    const inWarehouse = entry.subject.kind === "project" ? deleted[entry.id] : 0;
    // Undefined: the entry was added after the run started, so the next run is its first.
    if (inWarehouse === undefined) continue;
    if (open.has(entry.id)) {
      settled = false;
    } else if (inWarehouse > 0 || entry.lastChangeAt === null) {
      await list.put({ ...entry, lastChangeAt: now });
    } else if (now - entry.lastChangeAt >= KEEP_AFTER_LAST_CHANGE_MS) {
      await list.remove(entry.id);
    }
  }
  return settled;
}

/** After a warehouse run whose end is not known: it may have deleted rows just now. */
export async function unsettleErasures(list: ErasureList): Promise<void> {
  const { entries } = await list.list();
  for (const entry of entries) {
    if (entry.subject.kind === "project" && entry.lastChangeAt !== null) await list.put({ ...entry, lastChangeAt: null });
  }
}

/** The list as one run of the exporter sees it. Its files are read again only after `refresh`. */
export class RunErasureList implements ErasureList {
  private known: Map<string, ErasureEntry> | null = null;
  private unreadable = 0;

  constructor(private readonly files: ErasureList) {}

  refresh(): void { this.known = null; }

  async list(): Promise<{ entries: ErasureEntry[]; unreadable: number }> {
    if (!this.known) {
      const { entries, unreadable } = await this.files.list();
      this.known = new Map(entries.map((entry) => [entry.id, entry]));
      this.unreadable = unreadable;
    }
    return { entries: [...this.known.values()], unreadable: this.unreadable };
  }

  async put(entry: ErasureEntry): Promise<void> {
    await this.files.put(entry);
    this.known?.set(entry.id, entry);
  }

  async remove(id: string): Promise<void> {
    await this.files.remove(id);
    this.known?.delete(id);
  }
}

/** When the oldest erasure that is not known to be complete was asked for. */
export async function oldestUnfinishedErasure(list: ErasureList): Promise<number | null> {
  const { entries } = await list.list();
  const open = entries.filter((entry) => entry.lastChangeAt === null).map((entry) => entry.requestedAt);
  return open.length > 0 ? Math.min(...open) : null;
}
