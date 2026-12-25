/** The most a request of each type may ask for, and its processor time at p95. */
export interface Budget {
  db: number;
  store: number;
  kvReads: number;
  /** Writes to the key-value store that the request waits for. */
  kvWrites: number;
  cpuMs: number;
  /** The store is asked for the object's description, never its bytes. */
  headOnly?: true;
}

export const BUDGETS = {
  "health": { db: 0, store: 0, kvReads: 0, kvWrites: 0, cpuMs: 2 },
  "file": { db: 2, store: 1, kvReads: 1, kvWrites: 0, cpuMs: 5 },
  "file-not-modified": { headOnly: true, db: 2, store: 1, kvReads: 1, kvWrites: 0, cpuMs: 5 },
  "file-restricted": { db: 4, store: 1, kvReads: 1, kvWrites: 0, cpuMs: 10 },
  "zip-entry": { db: 2, store: 2, kvReads: 1, kvWrites: 0, cpuMs: 10 },
  "zip-entry-first": { db: 3, store: 4, kvReads: 1, kvWrites: 0, cpuMs: 50 },
  "refused": { db: 2, store: 0, kvReads: 1, kvWrites: 0, cpuMs: 5 },
  "api-one": { db: 3, store: 0, kvReads: 1, kvWrites: 0, cpuMs: 10 },
  "api-list": { db: 3, store: 0, kvReads: 1, kvWrites: 0, cpuMs: 15 },
  "file-list": { db: 3, store: 4, kvReads: 1, kvWrites: 0, cpuMs: 50 },
  "upload": { db: 8, store: 2, kvReads: 1, kvWrites: 0, cpuMs: 20 },
  // The upload session is what this request makes.
  "upload-start": { db: 5, store: 1, kvReads: 1, kvWrites: 1, cpuMs: 10 },
  "upload-complete": { db: 10, store: 3, kvReads: 1, kvWrites: 0, cpuMs: 20 },
  "change": { db: 8, store: 0, kvReads: 1, kvWrites: 0, cpuMs: 15 },
  // Bounded work, whose size the run's own subrequest budget sets.
  "scheduled": { db: Infinity, store: Infinity, kvReads: Infinity, kvWrites: Infinity, cpuMs: 10_000 },
} satisfies Record<string, Budget>;

export type RequestType = keyof typeof BUDGETS;

/** Requests still over budget, by case name, as `run.ts --check` prints them. A fix removes its line. */
export const KNOWN_OVER: Record<string, string> = {};
