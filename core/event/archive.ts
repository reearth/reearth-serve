/**
 * Ports to the warehouse that keeps events after they leave the live database
 * (ADR-007, "Retention"). Only the event exporter holds implementations of them.
 */

/** A row of `events` as it is staged and kept: the live columns under their own names, nothing added. */
export type ArchivedEvent = {
  seq: number;
  id: string;
  type: string;
  schema_version: number;
  project_id: string;
  asset_id: string | null;
  timestamp: number;
  actor_type: string;
  actor_id: string | null;
  data: string;
};

export type StagedPart = { name: string; rows: number; sha256: string };

/** One attempt to export one day. */
export type StagingRun = { day: string; token: string };

/** Written last, so a run that has one is complete. */
export type StagingManifest = StagingRun & { rows: number; parts: StagedPart[] };

/** Private files that hold a day's rows until they are deleted from the live database. */
export interface ExportStaging {
  write(run: StagingRun, name: string, body: string): Promise<void>;
  /** Null when the file is gone: staging expires on its own. */
  read(run: StagingRun, name: string): Promise<string | null>;
  remove(run: StagingRun): Promise<void>;
}

/** Events up to and including `until`, Unix milliseconds. */
export type EraseTarget = { id: string; until: number } & ({ projectId: string } | { actorId: string });

export type ArchiveTask =
  /** Adds the staged rows that are missing, repairs duplicates, then checks every staged ID. */
  | { kind: "export"; manifest: StagingManifest }
  /** Deletes the months before `before`, itself the first day of a month (YYYY-MM-DD). */
  | { kind: "expire"; before: string }
  | { kind: "erase"; targets: EraseTarget[] }
  /** Drops snapshots older than 7 days, except the current one, and files no snapshot names. */
  | { kind: "cleanup" };

export type ArchiveResult =
  /** `rows` is how many staged IDs the committed table holds exactly once. */
  | { kind: "export"; rows: number }
  | { kind: "expire" }
  /** Rows deleted, by target ID. */
  | { kind: "erase"; deleted: Record<string, number> }
  | { kind: "cleanup" };

export type ArchiveStatus =
  | { state: "running" }
  | { state: "succeeded"; result: ArchiveResult }
  | { state: "failed"; error: string }
  /** The archive has no memory of the task: it never started, or its process died. */
  | { state: "unknown" };

/** Runs one task at a time, in the background. */
export interface EventArchive {
  /** Resolves once the task runs. Refuses with `archive_busy` while another does. The archive stops it by itself before `deadline`. */
  start(id: string, task: ArchiveTask, deadline: number): Promise<void>;
  /** Throws when the archive cannot be asked, which says nothing about the task. */
  status(id: string): Promise<ArchiveStatus>;
}

/** `code` is a fixed word, such as `archive_busy`. What the archive said is never part of it. */
export class ArchiveError extends Error {
  constructor(readonly code: string) {
    super(`Event archive: ${code}`);
    this.name = "ArchiveError";
  }
}

/** Why an erased person's or project's data must stay gone, in random IDs and row keys only. */
export type ErasureSubject =
  | { kind: "project"; projectId: string }
  | {
    kind: "person";
    actorIds: string[];
    /** `createdAt` tells this claim of a hostname from a later one by somebody else. */
    siteHosts: { hostname: string; createdAt: number }[];
    credentialIds: string[];
  };

export type ErasureEntry = {
  id: string;
  requestedAt: number;
  subject: ErasureSubject;
  /** When the last change to either store was complete. Null while one is under way, or may have been. */
  lastChangeAt: number | null;
};

/**
 * Erasures to repeat after a database restore, kept outside the database.
 * It never holds a user ID.
 */
export interface ErasureList {
  put(entry: ErasureEntry): Promise<void>;
  /** `unreadable` counts entries that exist and cannot be applied. */
  list(): Promise<{ entries: ErasureEntry[]; unreadable: number }>;
  remove(id: string): Promise<void>;
}
