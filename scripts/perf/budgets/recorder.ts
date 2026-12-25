/**
 * What one request asked of its database, key-value store, object store, queues
 * and external directory. Each request has a log of its own, which its work after
 * the response still finds.
 *
 * `start` and `end` count events, not time: a Worker's clock stands still while
 * it computes, and order is all that `waits` needs.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type Kind = "db" | "kv" | "store" | "queue" | "directory" | "fetch";

export interface Statement {
  sql: string;
  args: string;
  rowsRead?: number;
}

export interface Operation {
  kind: Kind;
  name: string;
  /** What was asked, to find the same question asked twice. */
  target: string;
  statements?: Statement[];
  start: number;
  end: number;
}

const QUIET_MS = 15;
const STUCK_MS = 10_000;

interface Log { clock: number; operations: Operation[]; closed: boolean }

const current = new AsyncLocalStorage<Log | "not counted">();
let last: Log | undefined;
const late: string[] = [];

/** Counts what `work` asks for, and what it leaves running. */
export function recorded<T>(work: () => T): T {
  last = { clock: 0, operations: [], closed: false };
  return current.run(last, work);
}

/** Runs what the harness asks for itself. */
export function notCounted<T>(work: () => T): T {
  return current.run("not counted", work);
}

/** The operations of the last request, once none has run for a moment. */
export async function taken(): Promise<Operation[]> {
  const log = last;
  if (!log) return [];
  const from = Date.now();
  for (let seen = -1; seen !== log.clock || log.operations.some((op) => op.end === Infinity);) {
    if (Date.now() - from > STUCK_MS) throw new Error(`still running: ${log.operations.filter((op) => op.end === Infinity).map((op) => `${op.kind} ${op.name}`).join(", ")}`);
    seen = log.clock;
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
  }
  log.closed = true;
  return log.operations;
}

/** Operations that began after their request had been counted. Any of them makes a count wrong. */
export function missed(): string[] {
  return late;
}

export async function record<T>(
  op: Pick<Operation, "kind" | "name" | "target" | "statements">,
  work: () => Promise<T>,
  inspect?: (value: T, op: Operation) => void,
): Promise<T> {
  // A response body that is read slowly is produced outside its request's context. One request runs at a time,
  // so such an operation belongs to the last one.
  const log = current.getStore() ?? last;
  if (!log || log === "not counted") return work();
  if (log.closed) late.push(`${op.kind} ${op.name} ${op.target}`);
  const entry: Operation = { ...op, start: ++log.clock, end: Infinity };
  log.operations.push(entry);
  try {
    const value = await work();
    inspect?.(value, entry);
    return value;
  } finally {
    entry.end = ++log.clock;
  }
}

export interface Summary {
  db: number;
  dbTrips: number;
  kvReads: number;
  kvWrites: number;
  store: number;
  queue: number;
  /** Calls to the external directory. */
  directory: number;
  /** Any other outbound request, such as one for the signing keys. */
  fetch: number;
  /** The longest chain of operations that each began after the one before had ended. */
  waits: number;
  rowsRead: number;
  /** Reads asked more than once with the same arguments. */
  repeated: string[];
}

export function summarize(ops: Operation[]): Summary {
  const count = (kind: Kind) => ops.filter((op) => op.kind === kind).length;
  const db = ops.filter((op) => op.kind === "db");
  const statements = db.flatMap((op) => op.statements ?? []);
  const seen = new Map<string, number>();
  for (const op of ops) {
    const reads = op.kind === "db"
      ? (op.statements ?? []).filter((s) => /^\s*select/i.test(s.sql)).map((s) => `${brief(s.sql)} ${s.args}`)
      : op.kind === "store" || (op.kind === "kv" && op.name === "get") ? [`${op.name} ${op.target}`] : [];
    for (const read of reads) seen.set(read, (seen.get(read) ?? 0) + 1);
  }
  return {
    db: statements.length,
    dbTrips: db.length,
    kvReads: ops.filter((op) => op.kind === "kv" && op.name === "get").length,
    kvWrites: ops.filter((op) => op.kind === "kv" && op.name !== "get").length,
    store: count("store"),
    queue: count("queue"),
    directory: count("directory"),
    fetch: count("fetch"),
    waits: longestChain(ops),
    rowsRead: statements.reduce((n, s) => n + (s.rowsRead ?? 0), 0),
    repeated: [...seen].filter(([, n]) => n > 1).map(([read, n]) => `${n}x ${read}`),
  };
}

function longestChain(ops: Operation[]): number {
  const sorted = [...ops].sort((a, b) => a.end - b.end);
  const depth = new Map<Operation, number>();
  let longest = 0;
  for (const op of sorted) {
    let before = 0;
    for (const other of sorted) {
      if (other.end >= op.end) break;
      if (other.end < op.start) before = Math.max(before, depth.get(other)!);
    }
    depth.set(op, before + 1);
    longest = Math.max(longest, before + 1);
  }
  return longest;
}

/** The kind of an outbound request, by where it goes. */
export function kindOfFetch(url: string, directory: string | undefined): Kind {
  return directory && new URL(url).origin === new URL(directory).origin ? "directory" : "fetch";
}

export function brief(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 110);
}
