import {
  ArchiveError, type ArchivedEvent, type ArchiveResult, type ArchiveStatus, type ArchiveTask, type ErasureEntry, type ErasureList,
  type EraseTarget, type EventArchive, type ExportStaging, type StagingManifest, type StagingRun,
} from "../../core/event/archive";

export class MemoryExportStaging implements ExportStaging {
  readonly files = new Map<string, string>();

  async write(run: StagingRun, name: string, body: string): Promise<void> { this.files.set(key(run, name), body); }
  async read(run: StagingRun, name: string): Promise<string | null> { return this.files.get(key(run, name)) ?? null; }
  async remove(run: StagingRun): Promise<void> {
    for (const name of [...this.files.keys()]) if (name.startsWith(key(run, ""))) this.files.delete(name);
  }
}

const key = (run: StagingRun, name: string) => `${run.day}/${run.token}/${name}`;

export class MemoryErasureList implements ErasureList {
  readonly entries = new Map<string, string>();
  unreadable = 0;

  async put(entry: ErasureEntry): Promise<void> { this.entries.set(entry.id, JSON.stringify(entry)); }
  async list(): Promise<{ entries: ErasureEntry[]; unreadable: number }> {
    return { entries: [...this.entries.values()].map((text) => JSON.parse(text) as ErasureEntry), unreadable: this.unreadable };
  }
  async remove(id: string): Promise<void> { this.entries.delete(id); }
}

/** How the next task goes, once. `killed-*` is a process that dies and forgets the task. */
export type NextRun = "hangs" | "fails" | "killed-before-commit" | "killed-after-commit" | "loses-a-row";

/**
 * A warehouse in a list. It keeps what the real one guarantees: a task is one
 * commit or none, a merge adds only missing IDs, and one task runs at a time.
 * `rows` can hold an ID twice, as the real table can.
 */
export class MemoryEventArchive implements EventArchive {
  rows: ArchivedEvent[] = [];
  readonly started: ArchiveTask[] = [];
  next: NextRun | null = null;
  private current: { id: string; status: ArchiveStatus } | null = null;

  constructor(private readonly staging: ExportStaging) {}

  async start(id: string, task: ArchiveTask): Promise<void> {
    if (this.current?.status.state === "running") throw new ArchiveError("archive_busy");
    const behaviour = this.next;
    this.next = null;
    this.started.push(task);
    this.current = { id, status: { state: "running" } };
    if (behaviour === "hangs") return;
    const outcome = await this.run(task, behaviour === "loses-a-row");
    if ("error" in outcome || behaviour === "fails") {
      this.current.status = { state: "failed", error: "error" in outcome ? outcome.error : "task_failed" };
      return;
    }
    if (behaviour !== "killed-before-commit") this.rows = outcome.rows;
    this.current = behaviour === "killed-before-commit" || behaviour === "killed-after-commit"
      ? null
      : { id, status: { state: "succeeded", result: outcome.result } };
  }

  async status(id: string): Promise<ArchiveStatus> {
    return this.current?.id === id ? this.current.status : { state: "unknown" };
  }

  /** The process dies or stops itself, with or without a task. */
  kill(): void { this.current = null; }

  private async run(task: ArchiveTask, loseRow: boolean): Promise<{ rows: ArchivedEvent[]; result: ArchiveResult } | { error: string }> {
    switch (task.kind) {
      case "export": {
        const staged = await this.stagedRows(task.manifest);
        if (!staged) return { error: "staging_incomplete" };
        const rows = merge(this.rows, loseRow ? staged.slice(1) : staged);
        const copies = new Map<string, number>();
        for (const { id } of rows) copies.set(id, (copies.get(id) ?? 0) + 1);
        const found = staged.filter(({ id }) => copies.get(id) === 1).length;
        return { rows, result: { kind: "export", rows: found } };
      }
      case "expire":
        return { rows: this.rows.filter((row) => row.timestamp >= Date.parse(task.before)), result: { kind: "expire" } };
      case "erase": {
        const deleted: Record<string, number> = {};
        let rows = this.rows;
        for (const target of task.targets) {
          const kept = rows.filter((row) => !isTarget(row, target));
          deleted[target.id] = rows.length - kept.length;
          rows = kept;
        }
        return { rows, result: { kind: "erase", deleted } };
      }
      case "cleanup":
        return { rows: this.rows, result: { kind: "cleanup" } };
    }
  }

  private async stagedRows(manifest: StagingManifest): Promise<ArchivedEvent[] | null> {
    const rows: ArchivedEvent[] = [];
    for (const part of manifest.parts) {
      const body = await this.staging.read(manifest, part.name);
      if (body === null) return null;
      rows.push(...body.split("\n").filter(Boolean).map((line) => JSON.parse(line) as ArchivedEvent));
    }
    return rows.length === manifest.rows ? rows : null;
  }
}

/** Also drops the second copy of a staged row that is there twice. */
function merge(table: ArchivedEvent[], staged: ArchivedEvent[]): ArchivedEvent[] {
  const stagedIds = new Set(staged.map((row) => row.id));
  const seen = new Set<string>();
  const kept = table.filter(({ id }) => {
    if (!stagedIds.has(id)) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return [...kept, ...staged.filter(({ id }) => !seen.has(id))];
}

function isTarget(row: ArchivedEvent, target: EraseTarget): boolean {
  if (row.timestamp > target.until) return false;
  return "projectId" in target ? row.project_id === target.projectId : row.actor_id === target.actorId;
}
