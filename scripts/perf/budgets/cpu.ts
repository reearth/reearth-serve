/**
 * Compares the processor time of the Worker for a request with that of a fixed piece of work, and the ratio with its limit.
 *
 *   npm run perf:cpu -- [--runs N]
 *
 * A ratio over its limit is measured again, because a busy machine raises one now and then and a slower request raises each.
 * Only the smallest counts. With `--runs` every case is measured N times, which shows how far the ratios spread on this machine.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { casesOf, type Case } from "./cases";
import { CPU } from "./limits";
import { startServer, type Ask, type Server } from "./server";
import { buildWorld } from "./world";

const { values } = parseArgs({ options: { runs: { type: "string" } } });
const MOST_RUNS = 3;
const runs = Number(values.runs ?? MOST_RUNS);
if (!(runs >= 1)) throw new Error(`--runs ${values.runs} is not a number of runs`);
const ROUNDS = 5;
/** The clock of a process counts in steps of 10 ms, so each measurement repeats its work to some 200 ms. */
const WORK_REPEATS = 15;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

const ratios = new Map<string, number[]>();
const smallest = (name: string) => Math.min(...ratios.get(name)!);
let names = Object.keys(CPU);
for (let run = 0; run < runs && names.length > 0; run++) {
  const server = await startServer("workers");
  try {
    const cpuMs = clockOf(workerdOf(process.pid));
    const cases = casesOf(server, await buildWorld(server, { large: false }));
    for (const name of names) {
      const c = cases.find((c) => c.name === name);
      if (!c) throw new Error(`no case ${name}, which has a limit in limits.ts`);
      const { ratio, work, request } = await ratioOf(server, c, CPU[name].repeats, cpuMs);
      ratios.set(name, [...(ratios.get(name) ?? []), ratio]);
      console.log(`${name}: ${ratio.toFixed(2)} times the fixed work, limit ${CPU[name].limit} (${request.toFixed(1)} ms and ${work.toFixed(1)} ms of processor time here)`);
    }
  } finally {
    await server.stop();
  }
  if (!values.runs) names = names.filter((name) => smallest(name) > CPU[name].limit);
}

for (const [name, all] of ratios) {
  const { limit } = CPU[name];
  if (all.length > 1) console.log(`${name}: ${all.length} runs, median ${median(all).toFixed(2)}, ${smallest(name).toFixed(2)} to ${Math.max(...all).toFixed(2)}, limit ${limit}`);
  if (smallest(name) <= limit) continue;
  console.error(`OVER BUDGET: ${name}, processor time ${smallest(name).toFixed(2)} > ${limit} times the fixed work, the smallest of ${all.length}. Find the function with: npm run perf:profile -- --runtime workers --small --requests 20 --only "${name}"\nRaise the limit in scripts/perf/budgets/limits.ts only for a written reason.`);
  process.exitCode = 1;
}

/** Each round compares the request with the work just before it, so that a machine that slows down slows both. */
async function ratioOf(server: Server, c: Case, repeats: number, cpuMs: () => number) {
  const timed = async (times: number, work: (i: number) => Promise<unknown>) => {
    const from = cpuMs();
    for (let i = 0; i < times; i++) await work(i);
    return (cpuMs() - from) / times;
  };
  const rounds = [];
  // The first round lets the compiler settle and is dropped.
  for (let round = -1; round < ROUNDS; round++) {
    const work = await timed(WORK_REPEATS, () => server.control("work"));
    const asks: Ask[] = [];
    for (let i = 0; i < repeats; i++) asks.push(c.ask ?? (await c.prepare!()));
    const request = await timed(repeats, async (i) => {
      if (c.cold) await server.control("cold", { query: c.cold });
      const reply = await server.send(asks[i]);
      if (reply.status !== c.status || (c.check && !c.check(reply))) throw new Error(`${c.name}: ${reply.status}`);
    });
    if (round >= 0) rounds.push({ work, request, ratio: request / work });
  }
  return { ratio: median(rounds.map((r) => r.ratio)), work: median(rounds.map((r) => r.work)), request: median(rounds.map((r) => r.request)) };
}

/** The process that runs the Worker, a grandchild of this one. */
function workerdOf(pid: number): number {
  const children = (of: number, ...name: string[]) => {
    try {
      return execFileSync("pgrep", ["-P", String(of), ...name], { encoding: "utf8" }).trim().split("\n").map(Number);
    } catch {
      return [];
    }
  };
  const found = children(pid).flatMap((child) => children(child, "workerd"));
  if (found.length !== 1) throw new Error(`${found.length} workerd processes, not one`);
  return found[0];
}

/** Processor time in ms of a process with all its threads. `ps` counts in whole seconds on Linux, so `/proc` is read there. */
function clockOf(pid: number): () => number {
  if (process.platform === "linux") {
    return () => {
      // The fields after the name in parentheses; the 12th and 13th are user and system time in ticks of 10 ms.
      const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
      return (Number(fields[11]) + Number(fields[12])) * 10;
    };
  }
  return () => execFileSync("ps", ["-o", "cputime=", "-p", String(pid)], { encoding: "utf8" }).trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0) * 1000;
}
