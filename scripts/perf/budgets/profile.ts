/**
 * Where the processor time of one request type goes, in both runtimes.
 *
 *   npm run perf:profile -- --only "GET asset" [--runtime node|workers] [--requests 300] [--batches 5] [--top 15] [--small] [--entries N]
 *
 * The profiler samples; time the process spent idle is left out, and the rest is divided by the requests sent.
 */
import { parseArgs } from "node:util";
import { casesOf, type Case } from "./cases";
import { startServer, type Runtime, type Server } from "./server";
import { buildWorld } from "./world";

const { values } = parseArgs({
  options: {
    runtime: { type: "string", default: "node" }, only: { type: "string", default: "" }, requests: { type: "string", default: "300" },
    batches: { type: "string", default: "5" }, top: { type: "string", default: "15" }, small: { type: "boolean", default: false }, entries: { type: "string" }, brief: { type: "boolean", default: false },
  },
});

interface Frame { functionName: string; url: string; lineNumber: number }
interface Profile { nodes: { id: number; callFrame: Frame; children?: number[] }[]; samples: number[]; timeDeltas: number[] }

const server = await startServer(values.runtime as Runtime, { inspect: true });
try {
  const world = await buildWorld(server, { large: !values.small, entries: values.entries ? Number(values.entries) : undefined });
  const profiler = await (server.runtime === "node" ? overHttp(server) : overInspector(server));
  const wanted = values.only.split("|");
  for (const c of casesOf(server, world).filter((c) => (!c.heavy || c.name === values.only) && wanted.some((w) => c.name.includes(w)))) await profileCase(c, profiler);
} finally {
  await server.stop();
}

interface Profiler { start(): Promise<void>; stop(): Promise<Profile>; sources: (frame: Frame) => string }

async function profileCase(c: Case, profiler: Profiler): Promise<void> {
  const requests = Number(values.requests);
  const perBatch: number[] = [];
  const self = new Map<string, number>();
  const total = new Map<string, number>();
  for (let batch = -1; batch < Number(values.batches); batch++) {
    const asks = [];
    for (let i = 0; i < requests; i++) asks.push(c.ask ?? (await c.prepare!()));
    // The first batch lets the compiler settle and is dropped.
    if (batch >= 0) await profiler.start();
    for (const ask of asks) {
      if (c.cold) await server.control("cold", { query: c.cold });
      const reply = await server.send(ask);
      if (reply.status !== c.status) throw new Error(`${c.name}: ${reply.status}`);
    }
    if (batch >= 0) perBatch.push(add(await profiler.stop(), profiler.sources, self, total) / requests);
  }
  const share = requests * perBatch.length;
  const sorted = [...perBatch].sort((a, b) => a - b);
  console.log(`\n${server.runtime}: ${c.name}: ${sorted[sorted.length >> 1].toFixed(2)} ms CPU a request (${sorted[0].toFixed(2)} to ${sorted.at(-1)!.toFixed(2)} over ${perBatch.length} batches of ${requests})`);
  if (values.brief) return;
  for (const [title, times] of [["self", self], ["with callees", total]] as const) {
    console.log(`  ${title}`);
    for (const [name, ms] of [...times].sort((a, b) => b[1] - a[1]).slice(0, Number(values.top))) console.log(`    ${(ms / share).toFixed(3)} ms  ${name}`);
  }
}

/** Adds one profile's times by function and returns the time that was not idle. */
function add(profile: Profile, source: (frame: Frame) => string, self: Map<string, number>, total: Map<string, number>): number {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const parents = new Map(profile.nodes.flatMap((n) => (n.children ?? []).map((child) => [child, n.id] as const)));
  const names = new Map(profile.nodes.map((n) => [n.id, `${n.callFrame.functionName || "(anonymous)"}  ${source(n.callFrame)}`]));
  let busy = 0;
  profile.samples.forEach((id, i) => {
    const ms = profile.timeDeltas[i] / 1000;
    const { functionName, url } = nodes.get(id)!.callFrame;
    if (functionName === "(idle)" || url === "node:inspector") return;
    busy += ms;
    self.set(names.get(id)!, (self.get(names.get(id)!) ?? 0) + ms);
    const seen = new Set<string>();
    for (let at: number | undefined = id; at !== undefined; at = parents.get(at)) seen.add(names.get(at)!);
    for (const name of seen) total.set(name, (total.get(name) ?? 0) + ms);
  });
  return busy;
}

async function overHttp(server: Server): Promise<Profiler> {
  return {
    start: () => server.control("profile", { query: "start" }),
    stop: () => server.control<Profile>("profile"),
    sources: ({ url, lineNumber }) => `${url.replace(/^.*?\/(?=(core|adapters|runtime|scripts|node_modules)\/)/, "").replace(/\?.*$/, "")}:${lineNumber}`,
  };
}

async function overInspector(server: Server): Promise<Profiler> {
  const targets = await (await fetch(`http://127.0.0.1:${server.inspectorPort}/json`)).json() as { webSocketDebuggerUrl: string; id: string }[];
  const target = targets.find((t) => t.id.includes("serve")) ?? targets[0];
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const waiting = new Map<number, (result: unknown) => void>();
  const scripts = new Map<string, string>();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as { id?: number; result?: unknown; method?: string; params?: { scriptId: string; url: string } };
    if (message.method === "Debugger.scriptParsed") scripts.set(message.params!.url, message.params!.scriptId);
    if (message.id !== undefined) waiting.get(message.id)?.(message.result);
  };
  const post = <T>(method: string, params: unknown = {}) => new Promise<T>((resolve) => {
    waiting.set(++id, resolve as (result: unknown) => void);
    socket.send(JSON.stringify({ id, method, params }));
  });
  await post("Debugger.enable");
  const bundle = [...scripts].find(([url]) => url.endsWith("worker.js"));
  const { scriptSource } = bundle ? await post<{ scriptSource: string }>("Debugger.getScriptSource", { scriptId: bundle[1] }) : { scriptSource: "" };
  await post("Debugger.disable");
  // The bundler names each module in a comment above it.
  let module = "";
  const modules = scriptSource.split("\n").map((line) => (module = /^\/\/ (\S+\.\w+)$/.exec(line)?.[1] ?? module));
  await post("Profiler.enable");
  await post("Profiler.setSamplingInterval", { interval: 100 });
  return {
    start: async () => { await post("Profiler.start"); },
    stop: async () => (await post<{ profile: Profile }>("Profiler.stop")).profile,
    sources: ({ url, lineNumber }) => (url.endsWith("worker.js") ? modules[lineNumber] : url),
  };
}
