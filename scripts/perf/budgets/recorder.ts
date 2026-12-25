/**
 * What one request asked of its database, key-value store, object store and
 * queues. Requests are measured one at a time, so one log per process is enough.
 *
 * `start` and `end` count events, not time: a Worker's clock stands still while
 * it computes, and order is all that `waits` needs.
 */
export type Kind = "db" | "kv" | "store" | "queue" | "fetch";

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

let clock = 0;
let operations: Operation[] = [];

export function reset(): void {
  clock = 0;
  operations = [];
}

export function taken(): Operation[] {
  return operations;
}

/** Resolves once no operation has run for a moment, so work left for after the response is counted. */
export async function settled(): Promise<void> {
  for (let seen = -1; seen !== clock || operations.some((op) => op.end === Infinity);) {
    seen = clock;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export async function record<T>(
  op: Pick<Operation, "kind" | "name" | "target" | "statements">,
  work: () => Promise<T>,
  inspect?: (value: T, op: Operation) => void,
): Promise<T> {
  const entry: Operation = { ...op, start: ++clock, end: Infinity };
  operations.push(entry);
  try {
    const value = await work();
    inspect?.(value, entry);
    return value;
  } finally {
    entry.end = ++clock;
  }
}

export interface Summary {
  db: number;
  dbTrips: number;
  kvReads: number;
  kvWrites: number;
  store: number;
  queue: number;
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

export function brief(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 110);
}
