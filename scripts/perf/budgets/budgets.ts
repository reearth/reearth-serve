/** The most a request of each type may ask for, and its processor time at p95. */
export interface Budget {
  /** Statements, for a request that reads. */
  db?: number;
  /** Calls to the database, for a request that writes: its batch is one call however many rows a change touches. */
  trips?: number;
  store: number;
  kvReads: number;
  /** Writes to the key-value store, also those the request leaves for after its response. */
  kvWrites: number;
  cpuMs: number;
  /** The store is asked for the object's description, never its bytes. */
  headOnly?: true;
}

/** Calls to an external directory, for every type: the caller's memberships, then the decision, which needs an answer of the first. */
export const DIRECTORY_CALLS = 2;

export const BUDGETS = {
  "health": { db: 0, store: 0, kvReads: 0, kvWrites: 0, cpuMs: 2 },
  "file": { db: 2, store: 1, kvReads: 1, kvWrites: 0, cpuMs: 5 },
  "file-not-modified": { headOnly: true, db: 2, store: 1, kvReads: 1, kvWrites: 0, cpuMs: 5 },
  "file-restricted": { db: 4, store: 1, kvReads: 1, kvWrites: 0, cpuMs: 10 },
  "zip-entry": { db: 2, store: 2, kvReads: 1, kvWrites: 0, cpuMs: 10 },
  "zip-entry-first": { db: 3, store: 4, kvReads: 1, kvWrites: 0, cpuMs: 50 },
  "refused": { db: 2, store: 0, kvReads: 1, kvWrites: 0, cpuMs: 5 },
  // The entry, the page that stands in for a missing one and the archive's status, asked for together.
  "refused-entry": { db: 2, store: 3, kvReads: 1, kvWrites: 0, cpuMs: 5 },
  "api-one": { db: 3, store: 0, kvReads: 1, kvWrites: 0, cpuMs: 10 },
  "api-list": { db: 3, store: 0, kvReads: 1, kvWrites: 0, cpuMs: 15 },
  "file-list": { db: 3, store: 4, kvReads: 1, kvWrites: 0, cpuMs: 50 },
  "upload": { trips: 8, store: 2, kvReads: 1, kvWrites: 0, cpuMs: 20 },
  // An anonymous upload without a session starts one, which is a write of its own.
  "upload-new-session": { trips: 8, store: 2, kvReads: 1, kvWrites: 1, cpuMs: 20 },
  "upload-start-new-session": { trips: 5, store: 1, kvReads: 1, kvWrites: 2, cpuMs: 10 },
  // The upload session is what this request makes.
  "upload-start": { trips: 5, store: 1, kvReads: 1, kvWrites: 1, cpuMs: 10 },
  "upload-complete": { trips: 10, store: 3, kvReads: 1, kvWrites: 0, cpuMs: 20 },
  "change": { trips: 8, store: 0, kvReads: 1, kvWrites: 0, cpuMs: 15 },
  // A hundred expired assets.
  "scheduled": { trips: 600, store: 110, kvReads: 1, kvWrites: 1, cpuMs: 10_000 },
} satisfies Record<string, Budget>;

export type RequestType = keyof typeof BUDGETS;
