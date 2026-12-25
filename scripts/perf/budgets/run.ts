/**
 * Runs one request of every type and prints what it asked for against its budget.
 *
 *   npm run perf:budgets -- [--runtime node|workers] [--small] [--entries N] [--only TEXT] [--timings N] [--memory] [--json FILE] [--check]
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { BUDGETS, KNOWN_OVER, type Budget } from "./budgets";
import { casesOf, type Case } from "./cases";
import { summarize, type Operation, type Summary } from "./recorder";
import { startServer, type Reply, type Runtime, type Server, type Taken } from "./server";
import { buildWorld } from "./world";

const { values } = parseArgs({
  options: {
    runtime: { type: "string", default: "node" }, small: { type: "boolean", default: false }, entries: { type: "string" }, only: { type: "string" },
    timings: { type: "string", default: "0" }, memory: { type: "boolean", default: false }, json: { type: "string" }, check: { type: "boolean", default: false },
  },
});

export interface Result {
  name: string;
  type: string;
  counts: Summary;
  operations: Operation[];
  cpuMs?: number[];
  ms?: number[];
  heldBytes?: number;
  mostBytes?: number;
  firstByteMs?: number[];
  pages?: number;
}

const server = await startServer(values.runtime as Runtime);
try {
  await main(server);
} finally {
  await server.stop();
}

async function main(server: Server): Promise<void> {
  const world = await buildWorld(server, { large: !values.small, entries: values.entries ? Number(values.entries) : undefined });
  const cases = casesOf(server, world).filter((c) => (values.memory || !c.heavy) && (!values.only || values.only.split("|").some((text) => c.name.includes(text))));
  const results: Result[] = [];
  for (const c of cases) {
    // One unmeasured request first, so a warm case is warm and the code has run once.
    await once(server, c, "");
    const { taken } = await once(server, c, "");
    const result: Result = { name: c.name, type: c.type, counts: summarize(taken.operations), operations: taken.operations, pages: c.pages };
    for (let i = 0; i < Number(values.timings); i++) {
      const { taken, reply } = await once(server, c, "");
      (result.ms ??= []).push(taken.ms ?? reply.ms);
      (result.firstByteMs ??= []).push(reply.firstByteMs);
      if (taken.cpuMs !== undefined) (result.cpuMs ??= []).push(taken.cpuMs);
    }
    if (values.memory) {
      const { taken } = await once(server, c, "memory");
      result.heldBytes = taken.heldBytes;
      result.mostBytes = taken.mostBytes;
    }
    results.push(result);
  }
  report(results);
  if (values.json) await writeFile(values.json, JSON.stringify(results, null, 1));
  if (values.check) check(results);
}

async function once(server: Server, c: Case, query: string): Promise<{ taken: Taken; reply: Reply }> {
  const ask = c.ask ?? (await c.prepare!());
  if (c.cold) await server.control("cold", { query: c.cold });
  await server.control("reset", { query });
  const reply = await server.send(ask);
  const taken = await server.control<Taken>("take");
  if (reply.status !== c.status || (c.check && !c.check(reply))) {
    throw new Error(`${c.name}: ${reply.status}, ${reply.bytes} bytes: ${reply.body.toString().slice(0, 300)}`);
  }
  return { taken, reply };
}

function overOf({ type, counts, operations, pages = 0 }: Result): string[] {
  const allowed: Budget = BUDGETS[type as keyof typeof BUDGETS];
  const budget = { ...allowed, store: allowed.store + pages };
  const over = (["db", "store", "kvReads", "kvWrites"] as const).filter((k) => counts[k] > budget[k]).map((k) => `${k} ${counts[k]} > ${budget[k]}`);
  if (budget.headOnly && operations.some((op) => op.kind === "store" && /^get/i.test(op.name))) over.push("reads the body");
  return over;
}

function report(results: Result[]): void {
  const at = (xs: number[] | undefined, q: number) => xs && [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))].toFixed(1);
  const rows = results.map((r) => ({
    request: r.name, waits: r.counts.waits, db: r.counts.db, trips: r.counts.dbTrips, store: r.counts.store, kvR: r.counts.kvReads, kvW: r.counts.kvWrites, queue: r.counts.queue, rows: r.counts.rowsRead,
    ...(r.cpuMs && { "cpu p50": at(r.cpuMs, 0.5), "cpu p95": at(r.cpuMs, 0.95) }),
    ...(r.ms && { "ms p50": at(r.ms, 0.5), "ms p95": at(r.ms, 0.95), "first byte": at(r.firstByteMs, 0.5) }),
    ...(r.heldBytes !== undefined && { "held MiB": (r.heldBytes / 1048576).toFixed(1), "with garbage": ((r.mostBytes ?? 0) / 1048576).toFixed(1) }),
    over: overOf(r).join(", "),
  }));
  console.table(rows);
}

/** Fails on a request over its budget that is not on the list, and on a listed one that is better than the list says. */
function check(results: Result[]): void {
  const failures = results.flatMap((r) => {
    const over = overOf(r).join(", ");
    const known = KNOWN_OVER[values.runtime as Runtime][r.name] ?? "";
    return over === known ? [] : [`${r.name}: ${over || "within budget"}; the list says ${known || "within budget"}`];
  });
  if (failures.length === 0) return;
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
