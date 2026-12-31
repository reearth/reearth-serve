/**
 * Runs one request of every type and prints what it asked for against its budget.
 *
 *   npm run perf:budgets -- [--runtime node|workers] [--directory] [--small] [--entries N] [--only TEXT] [--timings N] [--memory] [--json FILE]
 *   npm run perf:budgets -- [--runtime node|workers] [--directory] --check|--update [--accept-over]
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { BUDGETS, DIRECTORY_CALLS, type Budget, type RequestType } from "./budgets";
import { casesOf, type Case } from "./cases";
import { ROWS_OF_CASE, rowsAllowed } from "./limits";
import { summarize, type Operation, type Summary } from "./recorder";
import { startServer, type Reply, type Runtime, type Server, type Taken } from "./server";
import { buildWorld } from "./world";

const { values } = parseArgs({
  options: {
    runtime: { type: "string", default: "node" }, small: { type: "boolean", default: false }, entries: { type: "string" }, only: { type: "string" },
    directory: { type: "boolean", default: false }, update: { type: "boolean", default: false }, "accept-over": { type: "boolean", default: false },
    timings: { type: "string", default: "0" }, memory: { type: "boolean", default: false }, json: { type: "string" }, check: { type: "boolean", default: false },
  },
});

interface Result {
  name: string;
  type: RequestType;
  small?: string;
  counts: Summary;
  operations: Operation[];
  cpuMs?: number[];
  ms?: number[];
  heldBytes?: number;
  mostBytes?: number;
  firstByteMs?: number[];
  pages?: number;
}

if (values.runtime !== "node" && values.runtime !== "workers") throw new Error(`no runtime ${values.runtime}`);
const runtime: Runtime = values.runtime;
/** Compares with the recorded counts, or writes them. Both need the same fixtures and every case. */
const recording = values.check || values.update;
if (values.check && values.update) throw new Error("--check compares the recorded counts and --update replaces them");
if (recording && (values.only || values.entries || values.memory)) throw new Error("--check and --update run every case, without the heavy ones");
if (recording && runtime === "node" && values.directory) throw new Error("the counts with a directory are recorded on Workers");

const OVER = "; OVER ";

/** The types that ask an external directory about their caller. */
const SIGNED_IN = new Set<RequestType>(["file-restricted", "refused", "api-one", "api-list", "file-list", "upload", "upload-start", "upload-complete", "change"]);

const server = await startServer(runtime, { withDirectory: values.directory });
try {
  await main(server);
} finally {
  await server.stop();
}

async function main(server: Server): Promise<void> {
  const world = await buildWorld(server, { large: !(values.small || recording), entries: values.entries ? Number(values.entries) : undefined });
  const all = casesOf(server, world);
  const unknown = Object.keys(ROWS_OF_CASE).filter((name) => !all.some((c) => c.name === name));
  if (values.check && unknown.length > 0) throw new Error(`no case ${unknown.join(", ")}, which has a limit in limits.ts`);
  const cases = all.filter((c) => (values.memory || !c.heavy) && (!values.directory || SIGNED_IN.has(c.type)) && (!values.only || values.only.split("|").some((text) => c.name.includes(text))));
  if (cases.length === 0) throw new Error(`no case matches ${values.only}`);
  const results: Result[] = [];
  for (const c of cases) {
    // One unmeasured request first, so a warm case is warm and the code has run once.
    await once(server, c, "");
    const { taken } = await once(server, c, "");
    const result: Result = { name: c.name, type: c.type, small: c.small, counts: summarize(taken.operations), operations: taken.operations, pages: c.pages };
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
  const missed = await server.control<string[]>("missed");
  if (missed.length > 0) throw new Error(`began after their request was counted:\n${missed.join("\n")}`);
  if (recording) await compare(results);
  if (values.check && runtime === "workers") checkRows(results);
}

async function once(server: Server, c: Case, query: string): Promise<{ taken: Taken; reply: Reply }> {
  const ask = c.ask ?? (await c.prepare!());
  if (c.cold) await server.control("cold", { query: c.cold });
  await server.control("reset", { query });
  const reply = await server.send(ask);
  const taken = await server.control<Taken>("take");
  if (reply.status !== c.status || (c.check && !c.check(reply)) || (c.after && !(await c.after()))) {
    throw new Error(`${c.name}: ${reply.status}, ${reply.bytes} bytes, ${reply.lines} lines: ${reply.body.toString().slice(0, 300)}`);
  }
  return { taken, reply };
}

type Counts = Pick<Summary, "db" | "dbTrips" | "store" | "kvReads" | "kvWrites" | "queue" | "directory" | "fetch">;

function overOf({ type, small, counts, operations, pages = 0 }: Result, results: Result[]): string {
  const allowed: Budget = BUDGETS[type];
  const limits: Partial<Counts> = { db: allowed.db, dbTrips: allowed.trips, store: allowed.store + pages, kvReads: allowed.kvReads, kvWrites: allowed.kvWrites, directory: DIRECTORY_CALLS };
  const over = Object.entries(limits).flatMap(([key, limit]) => {
    const count = counts[key as keyof Counts];
    return limit !== undefined && count > limit ? [`${key} ${count} > ${limit}`] : [];
  });
  if (allowed.headOnly && operations.some((op) => op.kind === "store" && /^get/i.test(op.name))) over.push("reads the body");
  const same = results.find((r) => r.name === small)?.counts.db;
  if (same !== undefined && counts.db > same) over.push(`db grows from ${same}`);
  return over.join(", ");
}

function report(results: Result[]): void {
  const at = (xs: number[] | undefined, q: number) => xs && [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))].toFixed(1);
  const rows = results.map((r) => ({
    request: r.name, waits: r.counts.waits, db: r.counts.db, trips: r.counts.dbTrips, store: r.counts.store, kvR: r.counts.kvReads, kvW: r.counts.kvWrites, queue: r.counts.queue,
    dir: r.counts.directory, fetch: r.counts.fetch, rows: r.counts.rowsRead,
    ...(r.cpuMs && { "cpu p50": at(r.cpuMs, 0.5), "cpu p95": at(r.cpuMs, 0.95) }),
    ...(r.ms && { "ms p50": at(r.ms, 0.5), "ms p95": at(r.ms, 0.95), "first byte": at(r.firstByteMs, 0.5) }),
    ...(r.heldBytes !== undefined && { "held MiB": (r.heldBytes / 1048576).toFixed(1), "with garbage": ((r.mostBytes ?? 0) / 1048576).toFixed(1) }),
    over: overOf(r, results),
  }));
  console.table(rows);
}

function checkRows(results: Result[]): void {
  if (!results.some((r) => r.counts.rowsRead > 0)) throw new Error("the database no longer reports the rows it read");
  for (const { name, type, counts: { rowsRead }, operations } of results) {
    const allowed = rowsAllowed(name, type);
    if (rowsRead <= allowed) continue;
    const [most] = operations.flatMap((op) => op.statements ?? []).sort((a, b) => (b.rowsRead ?? 0) - (a.rowsRead ?? 0));
    console.error(`OVER BUDGET: ${name} (${type}), rows read ${rowsRead} > ${allowed}. ${most.rowsRead} of them by: ${most.sql.replace(/\s+/g, " ").trim()}\nAn index is probably missing or not used. Raise the limit in scripts/perf/budgets/limits.ts only for a written reason.`);
    process.exitCode = 1;
  }
}

/** How far each count is over its budget, by the text that names it. */
function excess(line = ""): Map<string, number> {
  return new Map((line.split(OVER)[1]?.split(", ") ?? []).map((text) => {
    const [, key = text, count = "0"] = /^(\S+) (\d+) > /.exec(text) ?? [];
    return [key, Number(count)];
  }));
}

/** Fails on any difference from the recorded counts, so a change in them shows in the diff. `--update` records them. */
async function compare(results: Result[]): Promise<void> {
  const file = path.join(import.meta.dirname, "counts", `${runtime}${values.directory ? "-directory" : ""}.json`);
  const before = JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as Record<string, string>;
  const now = Object.fromEntries(results.map((r) => {
    const { db, dbTrips, store, kvReads, kvWrites, queue, directory, fetch } = r.counts;
    const over = overOf(r, results);
    return [r.name, `db ${db} in ${dbTrips}, store ${store}, kv ${kvReads} + ${kvWrites}, queue ${queue}, directory ${directory}, fetch ${fetch}${over && `${OVER}${over}`}`];
  }));
  const differences = [...new Set([...Object.keys(before), ...Object.keys(now)])]
    .filter((name) => before[name] !== now[name])
    .map((name) => `${name}\n  recorded: ${before[name] ?? "nothing"}\n  now:      ${now[name] ?? "nothing"}`);
  if (differences.length === 0) return;
  console.error(differences.join("\n"));
  if (values.update) {
    const worse = Object.keys(now).filter((name) => {
      const allowed = excess(before[name]);
      return [...excess(now[name])].some(([key, count]) => count > (allowed.get(key) ?? -1));
    });
    if (worse.length > 0 && !values["accept-over"]) throw new Error(`further over budget, so not recorded without --accept-over: ${worse.join("; ")}`);
    await writeFile(file, `${JSON.stringify(now, null, 2)}\n`);
  } else {
    console.error("\nIf the change is meant, record it with npm run perf:budgets:update.");
    process.exitCode = 1;
  }
}
