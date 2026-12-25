import {
  ArchiveError, type ArchivedEvent, type ArchiveResult, type ArchiveTask, type ErasureList, type EventArchive,
  type ExportStaging, type StagedPart, type StagingManifest, type StagingRun,
} from "./archive";
import { oldestUnfinishedErasure, reapplyErasures, RunErasureList, settleErasures, unsettleErasures, type ErasureStore } from "./erasure";
import { expireActors, firstKeptMonth, type EventExpiryStore } from "./retention";
import type { EventRetention } from "./settings";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Longer than a scheduled Worker may run, so a live run never loses it. */
const RUN_LEASE_MS = 20 * MINUTE_MS;
const TASK_LEASE_MS = 60 * MINUTE_MS;
/** The archive stops this long before its lease ends, which also covers clocks that disagree. */
const DEADLINE_MARGIN_MS = 5 * MINUTE_MS;
const RETRY_BASE_MS = 10 * MINUTE_MS;
const RETRY_MAX_MS = DAY_MS;

/** Bounds one run. A day with more rows takes several. */
export const STAGING_LIMITS = { partRows: 5_000, parts: 60 };
const DELETE_BATCH = 1_000;
const MANIFEST = "manifest.json";

export const TASK_PERIOD_MS = { erase: DAY_MS, expire: DAY_MS, cleanup: 7 * DAY_MS } as const;
export type TaskName = keyof typeof TASK_PERIOD_MS;
const TASK_NAMES = ["erase", "expire", "cleanup"] as const satisfies readonly TaskName[];

export type Lease = { token: string; until: number; attempts: number };
export type ActiveDay = Lease & { day: string; state: "running" | "confirmed" };
export type ActiveTask = Lease & { name: TaskName };
export type PagePosition = { timestamp: number; seq: number };

export type ExportStatus = {
  oldestLiveEventAt: number | null;
  /** Days with events that are due and not yet exported. */
  unfinishedDays: number;
  /** Unix milliseconds. `export` is the last time nothing was left to export. */
  lastSuccess: Record<TaskName | "export", number | null>;
};

/** `event_exports`, `event_tasks` and the rows being moved. Every change below is conditional on the lease it names. */
export interface ExportStore {
  lock(token: string, now: number, until: number): Promise<boolean>;
  unlock(token: string): Promise<void>;

  /** Makes every UTC day before `before` that has live events `pending`, unless it is under way. */
  openDays(before: number, now: number): Promise<void>;
  activeDay(): Promise<ActiveDay | null>;
  /** The oldest `pending` day that is due becomes `running`, with one more attempt. */
  claimDay(token: string, now: number, until: number): Promise<ActiveDay | null>;
  confirmDay(token: string, now: number): Promise<boolean>;
  /** `done`, if the day has no live row left. */
  closeDay(token: string, now: number): Promise<boolean>;
  reopenDay(token: string, next: { now: number; nextAttemptAt: number; attempts: number; error: string | null }): Promise<void>;
  /** Live rows of `day` with no open delivery, by `timestamp` and `seq`, after `after`. */
  page(day: string, after: PagePosition | null, limit: number): Promise<ArchivedEvent[]>;
  /** Deletes these IDs from `day`, except one with an open delivery. Answers how many. */
  deleteExported(day: string, ids: readonly string[]): Promise<number>;

  activeTask(): Promise<ActiveTask | null>;
  /** Null unless the task is due and not running. */
  claimTask(name: TaskName, token: string, now: number, until: number): Promise<ActiveTask | null>;
  finishTask(token: string, now: number, nextAttemptAt: number): Promise<void>;
  failTask(token: string, nextAttemptAt: number): Promise<void>;
  /** Due at the next run. */
  requestTask(name: TaskName): Promise<void>;

  /** Records that nothing is left to export, if that is so. */
  markCaughtUp(now: number): Promise<void>;
  status(): Promise<ExportStatus>;
}

export type ExporterDeps = {
  store: ExportStore & Pick<EventExpiryStore, "deleteActorsUnusedSince">;
  erasures: ErasureStore;
  archive: EventArchive;
  staging: ExportStaging;
  list: ErasureList;
  settings: EventRetention;
  limits: typeof STAGING_LIMITS;
  now: () => number;
  /** One line of JSON. It never holds what an event says. */
  log: (entry: Record<string, unknown>) => void;
};

type RunDeps = ExporterDeps & { list: RunErasureList };

type Outcome = { state: "running" } | { state: "succeeded"; result: ArchiveResult } | { state: "failed"; error: string };

/**
 * One step of the export, expiry, erasure and cleanup of the log. Called on a
 * schedule. It starts at most one warehouse task and never waits for it: a later
 * call reads how it ended. Any call may stop at any point.
 */
export async function runExporter(given: ExporterDeps): Promise<"ran" | "locked"> {
  const deps: RunDeps = { ...given, list: new RunErasureList(given.list) };
  const token = crypto.randomUUID();
  const start = deps.now();
  if (!await deps.store.lock(token, start, start + RUN_LEASE_MS)) return "locked";
  try {
    await settleTask(deps);
    await settleDay(deps);
    if (!await deps.store.activeTask() && !await deps.store.activeDay()) await startNext(deps);
    await deps.store.markCaughtUp(deps.now());
    await expireActors(deps.store, deps.now(), deps.settings);
  } finally {
    try {
      deps.log({ event: "event_log_status", ...await exporterStatus(deps) });
    } finally {
      await deps.store.unlock(token);
    }
  }
  return "ran";
}

export async function exporterStatus({ store, list, now }: Pick<ExporterDeps, "store" | "list" | "now">) {
  const { oldestLiveEventAt, unfinishedDays, lastSuccess } = await store.status();
  const oldestErasureAt = await oldestUnfinishedErasure(list);
  const age = (at: number | null) => (at === null ? null : now() - at);
  return {
    oldestLiveEventAgeMs: age(oldestLiveEventAt), oldestUnfinishedErasureAgeMs: age(oldestErasureAt), unfinishedDays, lastSuccess,
  };
}

async function startNext(deps: RunDeps): Promise<void> {
  for (const name of TASK_NAMES) {
    if (await startTask(deps, name)) return;
  }
  const now = deps.now();
  await deps.store.openDays(startOfDay(now - deps.settings.liveMs), now);
  const run = await deps.store.claimDay(crypto.randomUUID(), now, now + TASK_LEASE_MS);
  if (run) await startExport(deps, run);
}

const startOfDay = (time: number) => Math.floor(time / DAY_MS) * DAY_MS;

/** False when the task is not due, or was complete without the archive. */
async function startTask(deps: RunDeps, name: TaskName): Promise<boolean> {
  const now = deps.now();
  const lease = await deps.store.claimTask(name, crypto.randomUUID(), now, now + TASK_LEASE_MS);
  if (!lease) return false;
  try {
    const task = await archiveTask(deps, name);
    if (task.kind === "erase" && task.targets.length === 0) {
      await finishTask(deps, lease, { kind: "erase", deleted: {} });
      return false;
    }
    await deps.archive.start(lease.token, task, lease.until - DEADLINE_MARGIN_MS);
  } catch (e) {
    await failTask(deps, lease, startError(e));
  }
  return true;
}

async function archiveTask(deps: RunDeps, name: TaskName): Promise<ArchiveTask> {
  switch (name) {
    case "erase":
      // A request that made this task due may have come after the list was read.
      deps.list.refresh();
      return { kind: "erase", targets: await reapplyErasures(deps.erasures, deps.list) };
    case "expire":
      return { kind: "expire", before: firstKeptMonth(deps.now(), deps.settings) };
    case "cleanup":
      return { kind: "cleanup" };
  }
}

async function settleTask(deps: ExporterDeps): Promise<void> {
  const lease = await deps.store.activeTask();
  if (!lease) return;
  const outcome = await outcomeOf(deps, lease);
  if (outcome.state === "running") return;
  if (outcome.state === "failed") return failTask(deps, lease, outcome.error);
  if (outcome.result.kind !== lease.name) return failTask(deps, lease, "wrong_result");
  await finishTask(deps, lease, outcome.result);
}

async function finishTask(deps: ExporterDeps, lease: ActiveTask, result: ArchiveResult): Promise<void> {
  if (result.kind === "erase" && !await settleErasures(deps.erasures, deps.list, result.deleted, deps.now())) {
    return failTask(deps, lease, "erasure_incomplete");
  }
  const now = deps.now();
  await deps.store.finishTask(lease.token, now, now + TASK_PERIOD_MS[lease.name]);
}

async function failTask(deps: ExporterDeps, lease: ActiveTask, error: string): Promise<void> {
  if (lease.name === "erase") await unsettleErasures(deps.list);
  await deps.store.failTask(lease.token, deps.now() + retryDelay(lease.attempts));
  deps.log({ event: "event_task_failed", task: lease.name, error, attempts: lease.attempts });
}

async function startExport(deps: ExporterDeps, run: ActiveDay): Promise<void> {
  try {
    const manifest = await stage(deps, run);
    if (manifest.rows === 0) return await closeOrRetry(deps, run, 0);
    await deps.archive.start(run.token, { kind: "export", manifest }, run.until - DEADLINE_MARGIN_MS);
  } catch (e) {
    await retryDay(deps, run, startError(e));
  }
}

async function stage({ store, staging, limits }: ExporterDeps, { day, token }: StagingRun): Promise<StagingManifest> {
  const run = { day, token };
  const parts: StagedPart[] = [];
  let after: PagePosition | null = null;
  while (parts.length < limits.parts) {
    const rows: ArchivedEvent[] = await store.page(day, after, limits.partRows);
    if (rows.length === 0) break;
    const name = `part-${String(parts.length).padStart(4, "0")}.ndjson`;
    const body = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
    await staging.write(run, name, body);
    parts.push({ name, rows: rows.length, sha256: await sha256(body) });
    after = rows[rows.length - 1];
    if (rows.length < limits.partRows) break;
  }
  const manifest = { ...run, parts, rows: parts.reduce((sum, part) => sum + part.rows, 0) };
  await staging.write(run, MANIFEST, JSON.stringify(manifest));
  return manifest;
}

async function settleDay(deps: ExporterDeps): Promise<void> {
  const run = await deps.store.activeDay();
  if (!run) return;
  if (run.state === "running") {
    const outcome = await outcomeOf(deps, run);
    if (outcome.state === "running") return;
    if (outcome.state === "failed") return retryDay(deps, run, outcome.error);
    const manifest = await readManifest(deps, run);
    if (!manifest) return retryDay(deps, run, "staging_gone");
    if (outcome.result.kind !== "export" || outcome.result.rows !== manifest.rows) return retryDay(deps, run, "not_confirmed");
    if (!await deps.store.confirmDay(run.token, deps.now())) return;
  }
  const deleted = await deleteConfirmed(deps, run);
  if (deleted === null) return retryDay(deps, run, "staging_gone");
  await closeOrRetry(deps, run, deleted);
}

async function readManifest({ staging }: ExporterDeps, run: ActiveDay): Promise<StagingManifest | null> {
  const text = await staging.read(run, MANIFEST);
  return text === null ? null : JSON.parse(text) as StagingManifest;
}

/** Null when a staged file is missing or is not the one the archive checked. */
async function deleteConfirmed(deps: ExporterDeps, run: ActiveDay): Promise<number | null> {
  const manifest = await readManifest(deps, run);
  if (!manifest) return null;
  let deleted = 0;
  for (const part of manifest.parts) {
    const body = await deps.staging.read(run, part.name);
    if (body === null || await sha256(body) !== part.sha256) return null;
    const ids = body.split("\n").filter(Boolean).map((line) => (JSON.parse(line) as ArchivedEvent).id);
    for (let i = 0; i < ids.length; i += DELETE_BATCH) {
      deleted += await deps.store.deleteExported(run.day, ids.slice(i, i + DELETE_BATCH));
    }
  }
  return deleted;
}

/** Rows left over arrived late, did not fit in this run, or wait for a webhook delivery to end. */
async function closeOrRetry(deps: ExporterDeps, run: ActiveDay, deleted: number): Promise<void> {
  const now = deps.now();
  if (!await deps.store.closeDay(run.token, now)) {
    await deps.store.reopenDay(run.token, deleted > 0
      ? { now, nextAttemptAt: now, attempts: 0, error: null }
      : { now, nextAttemptAt: now + retryDelay(run.attempts), attempts: run.attempts, error: null });
  }
  await deps.staging.remove(run);
}

async function retryDay(deps: ExporterDeps, run: ActiveDay, error: string): Promise<void> {
  const now = deps.now();
  await deps.store.reopenDay(run.token, { now, nextAttemptAt: now + retryDelay(run.attempts), attempts: run.attempts, error });
  await deps.staging.remove(run);
  deps.log({ event: "event_export_failed", day: run.day, error, attempts: run.attempts });
}

async function outcomeOf({ archive, now }: ExporterDeps, lease: Lease): Promise<Outcome> {
  const expired = now() >= lease.until;
  try {
    const status = await archive.status(lease.token);
    if (status.state === "unknown") return { state: "failed", error: "task_lost" };
    if (status.state === "running" && expired) return { state: "failed", error: "lease_expired" };
    return status;
  } catch (e) {
    // Until the lease ends the task may still be at work.
    if (expired) return { state: "failed", error: "archive_unreachable" };
    throw e;
  }
}

const startError = (e: unknown) => (e instanceof ArchiveError ? e.code : "start_failed");

const retryDelay = (attempts: number) => Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
