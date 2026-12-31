import { setTimeout as sleep } from "node:timers/promises";
import { unstable_readConfig } from "wrangler";
import { z } from "zod";
import { checkOrder, gitTest, isAncestor, report } from "./deploy-order";

const INPUTS = [
  "container/", "wrangler.toml", "package-lock.json", ".dockerignore", ".gitattributes",
  "scripts/deploy.sh", "scripts/deploy-containers.ts", "scripts/deploy-order.ts",
];
// Rebuild weekly to refresh packages installed during the build.
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
// Match timeout-minutes for the deploy job in ci.yml.
const JOB_LIMIT = 30 * 60 * 1000;
// An instance can take 15 minutes to stop before its replacement starts.
const WAIT = 20 * 60 * 1000;
const PAUSE = 10_000;

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const application = z.object({ id, name: z.string() });
const rollout = z.object({
  id,
  created_at: z.iso.datetime({ offset: true }).transform(Date.parse),
  status: z.enum(["pending", "progressing", "completed", "reverted", "replaced"]),
});
const nextPage = ["next_page", "next_page_token", "next_cursor", "cursor"];
const resultInfo = z.looseObject({
  total_count: z.int().nonnegative().optional(), total: z.int().nonnegative().optional(),
  total_pages: z.int().optional(),
});

function applicationNames() {
  const config = unstable_readConfig({ config: "wrangler.toml" }, { hideWarnings: true });
  const names = (config.containers ?? []).map((app) => id.parse(app.name)).sort();
  if (new Set(names).size !== names.length) throw new Error("Duplicate container application");
  return names;
}

class ReadFailure extends Error {
  constructor(message: string, readonly denied = false) {
    super(message);
  }
}

function unreadable(error: unknown): ReadFailure {
  if (error instanceof ReadFailure) return error;
  if (error instanceof z.ZodError) {
    const { path, code } = error.issues[0];
    return new ReadFailure(`unknown form at ${path.join(".") || "response"} (${code})`);
  }
  if (error instanceof SyntaxError) return new ReadFailure("unknown form at response (invalid_json)");
  return new ReadFailure("no answer");
}

async function get<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!token) throw new ReadFailure("no API token", true);
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account ?? "")}/containers/applications${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) throw new ReadFailure(`HTTP ${response.status}`, response.status === 401 || response.status === 403);
  const { result, result_info: info } = z.object({
    success: z.literal(true), result: z.array(schema), result_info: resultInfo.nullish(),
  }).parse(await response.json());
  const total = info?.total_count ?? info?.total;
  if (total !== undefined && total > result.length) throw new ReadFailure(`incomplete list (${result.length} of ${total})`);
  if (nextPage.some((key) => info?.[key]) || (info?.total_pages ?? 1) > 1) {
    throw new ReadFailure(`incomplete list (${result.length} of at least ${result.length + 1})`);
  }
  return result;
}

type Rollout = z.infer<typeof rollout>;

async function readHistories(names: string[], since: number, signal: AbortSignal) {
  const apps = await get("", application, signal).catch(unreadable);
  const histories = await Promise.all(names.map(async (name) => {
    const matches = apps instanceof ReadFailure ? [] : apps.filter((app) => app.name === name);
    const found = apps instanceof ReadFailure ? "unknown" : matches.length ? "yes" : "no";
    const prefix = `${name} found=${found}`;
    let all: Rollout[] | ReadFailure = [];
    if (apps instanceof ReadFailure) all = apps;
    else if (matches.length > 1) all = new ReadFailure("unknown form at result.name (duplicate)");
    else if (matches.length) all = await get(`/${matches[0].id}/rollouts`, rollout, signal).catch(unreadable);
    if (all instanceof ReadFailure) {
      return { name, entries: [], error: all, summary: `${prefix} read=unknown ours=unknown newest=unknown` };
    }
    const entries = all.filter((entry) => entry.created_at >= since);
    const newest = all.reduce<Rollout | undefined>((a, b) => !a || b.created_at > a.created_at ? b : a, undefined);
    const latest = newest ? `${new Date(newest.created_at).toISOString()} ${newest.status}` : "none";
    return { name, entries, summary: `${prefix} read=${all.length} ours=${entries.length} newest=${latest}` };
  }));
  const failed = histories.find((h) => h.error?.denied) ?? histories.find((h) => h.error);
  return { histories, failed };
}

type Histories = Awaited<ReturnType<typeof readHistories>>["histories"];

function logHistories(phase: "decision" | "wait", histories: Histories) {
  for (const { summary } of histories) console.error(`${phase} ${summary}`);
}

function observe(histories: Histories, seen: Map<string, Rollout>) {
  for (const { name, entries } of histories) {
    if (!entries.length) continue;
    const current = entries[0];
    // A second rollout means something else changed this application.
    if (entries.length > 1) return `${name}: ${entries.length} rollouts since deployment`;
    const previous = seen.get(name);
    if (previous && previous.id !== current.id) return `${name}: 1 rollout in this read, another rollout observed earlier`;
    if (current.status === "reverted" || current.status === "replaced") return `${name}: 1 rollout, ${current.status}`;
    seen.set(name, current);
  }
}

async function replacement(previous: unknown, own: string, names: string[]) {
  const [commit, time, ...recorded] = typeof previous === "string" ? previous.split(",") : [];
  if (commit === "manual") return "previous deployment was manual";
  if (!/^[0-9a-f]{40}$/.test(commit) || !z.iso.datetime({ precision: 3 }).safeParse(time).success) {
    return "no valid record for a single Worker version";
  }
  if (recorded.join(",") !== names.join(",")) return "container applications changed";
  const since = Date.parse(time);
  try {
    if (!isAncestor(commit, own)) return "recorded commit is not an ancestor";
    if (!gitTest("diff", "--quiet", "--no-ext-diff", "--no-textconv", commit, own, "--", ...INPUTS)) return "container inputs changed";
  } catch {
    return "could not compare container inputs";
  }
  const seen = new Map<string, Rollout>();
  for (let attempt = 1; ; attempt++) {
    const { histories, failed } = await readHistories(names, since, AbortSignal.timeout(20_000));
    const reason = observe(histories, seen);
    if (!reason && failed?.error && !failed.error.denied && attempt < 3) {
      await sleep(PAUSE);
      continue;
    }
    logHistories("decision", histories);
    if (reason) return reason;
    if (failed?.error) return `${failed.name}: unknown rollout count, could not read rollout history (${failed.error.message})`;
    const now = Date.now();
    if (since > now || now - since >= MAX_AGE) return "deployment outside the refresh interval";
    for (const { name, entries } of histories) {
      if (!entries.length) return `${name}: 0 rollouts since deployment`;
      const [entry] = entries;
      if (entry.status !== "completed") return `${name}: 1 rollout, ${entry.status}`;
      if (entry.created_at > now) return `${name}: 1 rollout in the future`;
      if (entry.created_at - since > JOB_LIMIT) return `${name}: 1 rollout after the deployment window`;
    }
    return;
  }
}

async function decide(own: string) {
  const order = process.env.CI === "true" ? checkOrder() : "manual";
  if (order === "skip") return "skip";
  const names = applicationNames();
  if (order !== "manual") {
    const reason = await replacement(order.containers, own, names);
    if (!reason && order.containers) {
      report("notice", `containers left as they are, unchanged since ${order.containers.slice(0, 40)}`);
      return `none ${order.containers}`;
    }
    report("notice", `containers are replaced: ${reason}`);
  } else {
    report("notice", "containers are replaced: manual deploy");
  }
  const commit = order === "manual" ? "manual" : own;
  return `immediate ${[commit, new Date(Date.now()).toISOString(), ...names].join(",")}`;
}

async function wait(record: string) {
  const [, time, ...names] = record.split(",");
  const since = Date.parse(time);
  const seen = new Map<string, Rollout>();
  const visibility = AbortSignal.timeout(2 * 60 * 1000);
  const deadline = AbortSignal.timeout(WAIT);
  console.error("Waiting for container rollouts...");
  let latest;
  let reason;
  let pending = false;
  do {
    latest = await readHistories(names, since, deadline);
    reason = observe(latest.histories, seen);
    if (reason) break;
    pending = [...seen.values()].some((entry) => entry.status !== "completed");
    if (!pending && (seen.size === names.length || latest.failed?.error?.denied || visibility.aborted)) break;
    try {
      await sleep(PAUSE, undefined, { signal: deadline });
    } catch (error) {
      if (!deadline.aborted) throw error;
    }
  } while (!deadline.aborted);

  logHistories("wait", latest.histories);
  if (reason) return reportFailure(reason);
  const error = latest.failed?.error;
  if (pending) return reportFailure(`A rollout did not finish.${error ? " Last read: " + error.message : ""}`);
  const missing = names.filter((name) => !seen.has(name));
  if (missing.length) {
    const detail = error ? ` (${error.message})` : "";
    return report("warning", `The Worker is live but no new rollout is visible for ${missing.join(", ")}${detail}.`);
  }
  console.error("Container rollouts complete.");
}

function reportFailure(reason: string) {
  report("error", `The Worker is live but the container rollouts are not confirmed. ${reason}`);
  process.exitCode = 1;
}

const [, , command, value] = process.argv;
if (command === "wait") {
  wait(value).catch(() => reportFailure("Could not check the rollout."));
} else {
  decide(value).then((decision) => console.log(decision)).catch((error) => {
    console.error(error instanceof z.ZodError ? unreadable(error).message : error);
    report("error", "Not deployed: pre-deployment checks failed. Nothing was changed. Run this job again.");
    process.exitCode = 1;
  });
}
