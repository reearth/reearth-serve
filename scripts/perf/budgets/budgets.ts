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

/** Requests still over budget, by case name, as `run.ts --check` prints them. A fix changes or removes its line. */
const OVER: Record<string, string> = {
  "health": "kvWrites 1 > 0",
  "file, 1 MiB range of the largest": "store 2 > 1",
  "file by version ID": "db 3 > 2",
  "304, 1 KiB": "reads the body",
  "304, largest": "reads the body",
  "restricted, not a member": "db 4 > 2",
  "no such entry, extracted": "store 3 > 0",
  "API asset, not a member": "db 4 > 2",
  "API asset, no caller": "kvWrites 1 > 0",
  "GET asset": "db 4 > 3",
  "GET asset, new process": "db 4 > 3",
  "GET asset with versions": "db 5 > 3",
  "GET me, 30 workspaces": "db 31 > 3",
  "list versions of an asset": "db 4 > 3",
  "file list, extracted 100": "db 4 > 3",
  "file list, extracted many": "db 4 > 3",
  "file list, zip of 100, cold": "db 4 > 3",
  "file list, zip of many, cold": "db 4 > 3",
  "file list, zip of many, no index, cold": "db 4 > 3",
  "upload 1 KiB, project": "db 12 > 8",
  "upload 1 MiB, project": "db 12 > 8",
  "upload 1 KiB, declared hash": "db 14 > 8",
  "upload 1 KiB, new session": "kvWrites 1 > 0",
  "upload new version": "db 14 > 8",
  "start direct upload, new session": "kvWrites 2 > 1",
  "complete direct upload": "db 13 > 10, kvReads 2 > 1, kvWrites 1 > 0",
  "complete direct upload, declared hash": "db 13 > 10, kvReads 2 > 1, kvWrites 1 > 0",
  "complete direct upload, 3 parts": "db 13 > 10, kvReads 2 > 1, kvWrites 1 > 0",
  "PATCH description": "db 11 > 8",
  "PATCH access": "db 11 > 8",
  "DELETE asset": "db 22 > 8, store 2 > 0",
  "DELETE archive with 40 files": "db 22 > 8, store 42 > 0",
};

export const KNOWN_OVER: Record<"node" | "workers", Record<string, string>> = {
  node: OVER,
  // R2 deletes many objects in one call, the S3 client one object in each.
  workers: { ...OVER, "DELETE archive with 40 files": "db 22 > 8, store 2 > 0" },
};
