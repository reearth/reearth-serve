import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, test } from "vitest";

const extractor = "reearth-serve-archiveextractorcontainer";
const thumbnail = "reearth-serve-thumbnailcontainer";
const unchanged = `├ no changes ${extractor}\n╰ No changes to be made\n├ no changes ${thumbnail}\n╰ No changes to be made`;
const day = 86_400_000;
const now = Date.UTC(2026, 11, 30);
const stamp = (commit: string, start = now - day) => `${commit},${new Date(start).toISOString()},${extractor},${thumbnail}`;
const rollout = (id: string, status = "completed", age = day) => ({
  id, status, created_at: new Date(now - age).toISOString(),
});
const recent = [rollout("old", "completed", 8 * day), rollout("current")];
const updated = (status: string) => [rollout("new", status, 0), ...recent];

type Page = { result: ReturnType<typeof rollout>[]; result_info: Record<string, unknown> };
type Reply = number | string | ReturnType<typeof rollout>[] | Page;
type Snapshot = Record<string, Reply>;
const healthy = { [extractor]: recent, [thumbnail]: recent };

const API = String.raw`
const fs = require("node:fs");
const timers = require("node:timers/promises");
const { FAKE, MANUAL } = process.env;
if (MANUAL) delete process.env.CI;
const phase = process.argv.includes("wait") ? "after" : "before";
const replies = JSON.parse(fs.readFileSync(FAKE + "/" + phase));
let index = -1;
let results;
Date.now = () => Number(process.env.NOW ?? ${now}) + elapsed;
const deadlines = new Map();
let elapsed = 0;
const timeout = AbortSignal.timeout;
AbortSignal.timeout = ms => {
  if (ms <= 60000) return timeout(ms);
  const controller = new AbortController();
  deadlines.set(ms, controller);
  fs.writeFileSync(FAKE + "/deadline", String(Math.max(...deadlines.keys())));
  return controller.signal;
};
timers.setTimeout = async ms => {
  elapsed += ms;
  for (const [limit, controller] of deadlines) if (elapsed >= limit) controller.abort();
};
require("node:module").syncBuiltinESMExports();
if (process.env.CONFIG_NOTE) {
  const wrangler = require("wrangler");
  const read = wrangler.unstable_readConfig;
  wrangler.unstable_readConfig = (args, options) => {
    if (!options?.hideWarnings) console.log("upgrade available");
    return read(args, options);
  };
}
global.fetch = async (url, options) => {
  const account = encodeURIComponent(process.env.CLOUDFLARE_ACCOUNT_ID);
  const base = "https://api.cloudflare.com/client/v4/accounts/" + account + "/containers/applications";
  fs.appendFileSync(FAKE + "/reads", phase + " " + url.slice(base.length) + "\n");
  if (!url.startsWith(base) || options.headers.Authorization !== "Bearer token") throw Error("unexpected request");
  let result;
  if (url === base) {
    results = replies[Math.min(++index, replies.length - 1)];
    result = Object.keys(results).map(name => ({ name, id: name }));
  } else {
    result = results[url.slice(base.length + 1, -"/rollouts".length)];
  }
  if (result === "invalid json") return new Response("private data");
  if (result === "offline") throw Error("private failure");
  if (result === "deadline") {
    await timers.setTimeout(10_000);
    options.signal.throwIfAborted();
    process.exit(2);
  }
  if (typeof result === "number") return new Response("private error", { status: result });
  if (result?.result_info) return Response.json({ success: true, ...result });
  return Response.json({ success: true, result });
};
`;

const NPX = `#!/bin/sh
if [ "$1" = tsx ] && [ -n "$DECISION_OUTPUT" ]; then echo "$DECISION_OUTPUT"; exit 0; fi
if [ "$1" = tsx ]; then shift; exec "$REAL_TSX" --require "$FAKE/../api.cjs" "$@"; fi
echo "$*" >> "$FAKE/calls"
case "$*" in
  "wrangler deployments status --json") file=status ;;
  "wrangler versions view "*) file=$4 ;;
  "wrangler deploy "*) cat "$FAKE/output"; exit "\${DEPLOY_EXIT:-0}" ;;
  *) exit 0 ;;
esac
if [ -f "$FAKE/$file" ]; then cat "$FAKE/$file"; else cat "$FAKE/error" >&2; exit 1; fi
`;

const NPM = `#!/bin/sh
echo "npm $* token=\${CLOUDFLARE_API_TOKEN-unset}" >> "$FAKE/calls"
mkdir -p build/server && grep '^[a-z_]* = ' wrangler.toml > build/server/wrangler.json
[ -z "$BUILD_FAILS" ] || exit 1
`;

let root: string;
let commits: { first: string; second: string; third: string; branch: string };

// Without maintenance.auto=false, a commit can start a repack that removes loose
// objects in the background while a test copies the repository.
const gitAt = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const git = (...args: string[]) => gitAt(join(root, "repo"), ...args);

function commit(message: string): string {
  git("commit", "-q", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "deploy-order-"));
  mkdirSync(join(root, "repo/scripts"), { recursive: true });
  mkdirSync(join(root, "bin"));
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
  writeFileSync(join(root, "api.cjs"), API);
  mkdirSync(join(root, "repo/container"));
  for (const dir of ["archive-extractor", "thumbnail"]) {
    mkdirSync(join(root, "repo/container", dir));
    writeFileSync(join(root, "repo/container", dir, "Dockerfile"), "FROM scratch");
  }
  writeFileSync(join(root, "repo/container/Dockerfile"), "FROM scratch\n");
  for (const file of ["scripts/deploy.sh", "scripts/deploy-order.ts", "scripts/deploy-containers.ts", "wrangler.toml"]) {
    cpSync(resolve(file), join(root, "repo", file));
  }
  writeFileSync(join(root, "bin/npx"), NPX);
  writeFileSync(join(root, "bin/curl"), `#!/bin/sh
echo "curl $*" >> "$FAKE/calls"
[ "$4" = "@-" ] && [ -p /dev/stdin ] || exit 1
read -r header
[ "$header" = "Authorization: Bearer token" ] || exit 1
if [ -n "$ACCOUNT_STATUS" ]; then
  if [ "$ACCOUNT_STATUS" = 22 ] && [ "$2" != --fail-with-body ]; then exit 22; fi
  echo '{"success":false,"errors":[{"code":42,"message":"refused","extra":"private"},{"code":43,"message":"missing scope"}],"result":"private"}'
  exit "$ACCOUNT_STATUS"
fi
echo '{"success":true,"result":[{"id":"account","name":"example"}]}'
`, { mode: 0o755 });
  writeFileSync(join(root, "bin/git"), `#!/bin/sh
if [ "$1" = diff ]; then
  echo "$*" > "$FAKE/diff"
  if [ -n "$DIFF_FAILS" ]; then exit 128; fi
fi
exec "${execFileSync("which", ["git"], { encoding: "utf8" }).trim()}" "$@"
`, { mode: 0o755 });
  writeFileSync(join(root, "bin/npm"), NPM);
  chmodSync(join(root, "bin/npx"), 0o755);
  chmodSync(join(root, "bin/npm"), 0o755);

  git("init", "-q", "-b", "main");
  git("add", "-A");
  const first = commit("first");
  const second = commit("second");
  const third = commit("third");
  // What actions/checkout leaves in a run of the second commit: main has moved
  // on, but origin/main still names the commit of the run.
  git("clone", "-q", "--bare", ".", join(root, "origin.git"));
  git("remote", "add", "origin", join(root, "origin.git"));
  git("update-ref", "refs/remotes/origin/main", second);
  git("checkout", "-q", "--detach", second);
  commits = { first, second, third, branch: commit("on a branch") };
  git("checkout", "-q", "--detach", second);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

type Production = {
  commits?: (string | undefined)[];
  error?: string;
  status?: string;
  record?: string;
  before?: Snapshot[];
  after?: Snapshot[];
  output?: string;
};
type Run = { args?: string[]; settings?: Record<string, string> };

async function deploy(production: Production, source = join(root, "repo"), { args = [], settings = {} }: Run = {}) {
  const { commits: running = [], error, status, record, before = [healthy], after = [healthy], output = unchanged } = production;
  const fake = mkdtempSync(join(root, "fake-"));
  // deploy.sh edits wrangler.toml while it runs, so each case has its own copy.
  const repo = join(fake, "repo");
  cpSync(source, repo, { recursive: true });
  writeFileSync(join(fake, "before"), JSON.stringify(before));
  writeFileSync(join(fake, "after"), JSON.stringify(after));
  writeFileSync(join(fake, "output"), output);
  if (error) writeFileSync(join(fake, "error"), error);
  else writeFileSync(join(fake, "status"), status ?? JSON.stringify({ versions: running.map((_, i) => ({ version_id: `v${i}` })) }));
  running.forEach((text, i) => {
    const bindings = [
      { type: "plain_text", name: "CONTAINER_ROLLOUTS", text: record },
      { type: "secret_text", name: "SIGNING_SECRET" },
      ...(text === undefined ? [] : [{ type: "plain_text", name: "DEPLOYED_COMMIT", text }]),
    ];
    writeFileSync(join(fake, `v${i}`), JSON.stringify({ resources: { bindings } }));
  });

  const env = {
    PATH: `${join(root, "bin")}:${process.env.PATH}`,
    HOME: root,
    REAL_TSX: resolve("node_modules/.bin/tsx"),
    FAKE: fake,
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_STEP_SUMMARY: join(fake, "summary"),
    CLOUDFLARE_ACCOUNT_ID: "account",
    CLOUDFLARE_API_TOKEN: "token",
    CLOUDFLARE_KV_NAMESPACE_ID: "kv",
    CLOUDFLARE_D1_DATABASE_ID: "d1",
    CLOUDFLARE_R2_BUCKET_NAME: "bucket",
    ...settings,
  };
  const { exitCode, stderr } = await new Promise<{ exitCode: unknown; stderr: string }>((done) => {
    execFile("bash", ["scripts/deploy.sh", ...args], { cwd: repo, env }, (failure, _, stderr) =>
      done({ exitCode: failure ? failure.code : 0, stderr }),
    );
  });
  const read = (file: string) => (existsSync(join(fake, file)) ? readFileSync(join(fake, file), "utf8") : "");
  const calls = read("calls").split("\n").filter(Boolean);
  const writes = calls.filter((call) => /migrations apply|wrangler deploy /.test(call));
  const reads = read("reads").trimEnd().split("\n").filter(Boolean);
  return { exitCode, stderr, calls, writes, repo, reads, diff: read("diff"), deadline: Number(read("deadline")), summary: read("summary") };
}

const everyWrite = (mode = "immediate", record = stamp(commits.second, now)) => [
  "wrangler d1 migrations apply reearth-serve --remote",
  `wrangler deploy --containers-rollout ${mode} --var DEPLOYED_COMMIT:${commits.second} --var CONTAINER_ROLLOUTS:${record}`,
];

describe.concurrent("deploy.sh", { timeout: 30_000 }, () => {
  test("changes nothing when production runs a newer commit, and says so", async ({ expect }) => {
    const result = await deploy({ commits: [commits.third] });
    expect(result).toMatchObject({ exitCode: 0, writes: [], reads: [] });
    expect(result.summary).toContain(`Not deployed: production runs ${commits.third}`);
    expect(result.stderr).toContain("::notice::Not deployed");
  });

  test("changes nothing when a newer commit has a part of the traffic", async ({ expect }) => {
    expect(await deploy({ commits: [commits.first, commits.third] })).toMatchObject({ exitCode: 0, writes: [] });
  });

  test("migrates, then deploys over an older commit and records its own", async ({ expect }) => {
    expect(await deploy({ commits: [commits.first] })).toMatchObject({ exitCode: 0, writes: everyWrite() });
  });

  test("deploys the same commit again", async ({ expect }) => {
    expect(await deploy({ commits: [commits.second] })).toMatchObject({ exitCode: 0, writes: everyWrite() });
  });

  test.for<[string, () => Production]>([
    ["there is no record", () => ({ commits: [undefined] })],
    ["a part of the traffic has no record", () => ({ commits: [commits.first, undefined] })],
    ["the record is not a commit", () => ({ commits: ["$(id)"] })],
    ["the commit does not exist", () => ({ commits: ["0".repeat(40)] })],
    ["the commit is not on main", () => ({ commits: [commits.branch] })],
    ["the Worker does not exist yet", () => ({ error: "This Worker does not exist on your account. [code: 10007]" })],
  ])("deploys with a warning when %s", async ([, production], { expect }) => {
    const result = await deploy(production());
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite() });
    expect(result.summary).toContain("does not say which commit of main it runs");
    expect(result.summary).not.toContain("$(id)");
  });

  test.for<[string, () => Production]>([
    ["Cloudflare refuses the request", () => ({ error: "Authentication error [code: 10000]" })],
    ["the answer is not JSON", () => ({ status: "<html>" })],
    ["the answer has another form", () => ({ status: "{}" })],
  ])("changes nothing and fails when %s", async ([, production], { expect }) => {
    const input = production();
    const result = await deploy(input);
    expect(result).toMatchObject({ exitCode: 1, writes: [] });
    expect(result.summary).toContain("Not deployed: pre-deployment checks failed");
    if (input.error) expect(result.stderr).toContain("wrangler deployments status failed: Authentication error [code: 10000]");
    expect(result.stderr).not.toContain("<html>");
  });

  const TOKEN = { CLOUDFLARE_API_TOKEN: "token" };

  test("builds with the ids and without the token, before anything changes", async ({ expect }) => {
    const { exitCode, calls } = await deploy({ commits: [commits.first] }, undefined, { settings: TOKEN });
    expect([exitCode, calls[0], calls.slice(-2)]).toEqual([0, "npm run build token=", everyWrite()]);
  });

  test("a build that fails changes nothing", async ({ expect }) => {
    const settings = { ...TOKEN, BUILD_FAILS: "1" };
    expect(await deploy({ commits: [commits.first] }, undefined, { settings })).toMatchObject({ exitCode: 1, writes: [] });
  });

  test("`build` needs no credentials and asks Cloudflare nothing, and `deploy` then deploys that build", async ({ expect }) => {
    const settings = { CLOUDFLARE_ACCOUNT_ID: "" };
    const built = await deploy({}, undefined, { args: ["build"], settings });
    expect(built).toMatchObject({ exitCode: 0, calls: ["npm run build token="] });
    expect(readFileSync(join(built.repo, "wrangler.toml"), "utf8")).toBe(readFileSync(resolve("wrangler.toml"), "utf8"));

    const deployed = await deploy({ commits: [commits.first] }, built.repo, { args: ["deploy"], settings: TOKEN });
    expect(deployed).toMatchObject({ exitCode: 0, writes: everyWrite() });
    expect(deployed.calls.filter((call) => call.startsWith("npm"))).toEqual([]);
  });

  test("`deploy` refuses a build of another commit, with other ids, or that failed", async ({ expect }) => {
    const refused = async (from: string) => {
      expect(await deploy({ commits: [commits.first] }, from, { args: ["deploy"] })).toMatchObject({ exitCode: 1, calls: [] });
    };
    const other = await deploy({}, undefined, { args: ["build"] });
    execFileSync("git", ["checkout", "-q", "--detach", commits.third], { cwd: other.repo });
    await refused(other.repo);
    for (const id of ["CLOUDFLARE_KV_NAMESPACE_ID", "CLOUDFLARE_D1_DATABASE_ID", "CLOUDFLARE_R2_BUCKET_NAME"]) {
      await refused((await deploy({}, undefined, { args: ["build"], settings: { [id]: "another" } })).repo);
    }
    await refused((await deploy({}, undefined, { args: ["build"], settings: { BUILD_FAILS: "1" } })).repo);
  });

  test("`deploy` without a build, and an unknown step, change nothing", async ({ expect }) => {
    for (const [step, exitCode] of [["deploy", 1], ["biuld", 2]] as const) {
      expect(await deploy({ commits: [commits.first] }, undefined, { args: [step] })).toMatchObject({ exitCode, calls: [] });
    }
  });

  test("changes nothing and fails when main cannot be fetched", async ({ expect }) => {
    const offline = join(root, "offline");
    cpSync(join(root, "repo"), offline, { recursive: true });
    execFileSync("git", ["remote", "set-url", "origin", join(root, "missing.git")], { cwd: offline });
    expect(await deploy({ commits: [commits.third] }, offline)).toMatchObject({ exitCode: 1, writes: [] });
  });

  test("changes nothing and fails without the history of main", async ({ expect }) => {
    const shallow = join(root, "shallow");
    execFileSync("git", ["clone", "-q", "--depth=1", `file://${join(root, "repo")}`, shallow], { stdio: "ignore" });
    expect(await deploy({ commits: [commits.third] }, shallow)).toMatchObject({ exitCode: 1, writes: [] });
  });
});

function checkout() {
  const repo = mkdtempSync(join(root, "checkout-"));
  cpSync(join(root, "repo"), repo, { recursive: true });
  return { repo, change: (...args: string[]) => gitAt(repo, ...args) };
}

describe.concurrent("container deployment", { timeout: 30_000 }, () => {
  const production = (): Production => ({ commits: [commits.first], record: stamp(commits.first) });
  const counts = (reads: string[], phase: string) => reads.filter((line) => line.startsWith(phase) && !line.includes("/")).length;

  const hour = 3_600_000;
  const completed = { [extractor]: updated("completed"), [thumbnail]: updated("completed") };
  const recorded = (result: Awaited<ReturnType<typeof deploy>>) => result.writes[1].split("CONTAINER_ROLLOUTS:")[1];

  test.for([
    ["two rollouts", [recent[1], rollout("second", "completed", day - 1)], 1],
    ["reverted", [rollout("current", "reverted")], 1],
    ["replaced", [rollout("current", "replaced")], 1],
    ["a changed ID", [rollout("other")], 2],
  ] as const)("preserves evidence of %s across partial reads", async ([, entries, attempts], { expect }) => {
    const before = [{ [extractor]: [...entries], [thumbnail]: 503 }, healthy];
    const result = await deploy({ ...production(), before });
    expect(result.writes[1]).toContain("--containers-rollout immediate");
    expect(counts(result.reads, "before")).toBe(attempts);
    expect(result.summary).toContain(`${extractor}: ${entries.length} rollout`);
  });

  test("allows the same pending rollout to finish during a retry", async ({ expect }) => {
    const before = [{ [extractor]: [rollout("current", "pending")], [thumbnail]: 503 }, healthy];
    const result = await deploy({ ...production(), before });
    expect(result.writes).toEqual(everyWrite("none", stamp(commits.first)));
    expect(result.stderr.match(/^decision /gm)).toHaveLength(2);
  });

  test("rechecks age on the final read", async ({ expect }) => {
    const age = 7 * day - 5000;
    const entries = [rollout("first", "completed", age)];
    const before = [{ [extractor]: entries, [thumbnail]: 503 }, { [extractor]: entries, [thumbnail]: entries }];
    const result = await deploy({ ...production(), record: stamp(commits.first, now - age), before });
    expect(result.writes[1]).toContain("--containers-rollout immediate");
  });

  test.for([
    ["future deployment", 1, "deployment outside the refresh interval"],
    ["future rollout within the job window", 0, `${extractor}: 1 rollout in the future`],
  ] as const)("rejects a %s", async ([, offset, reason], { expect }) => {
    const before = [{ [extractor]: [rollout("a", "completed", -1)], [thumbnail]: [rollout("b", "completed", 0)] }];
    const result = await deploy({ ...production(), record: stamp(commits.first, now + offset), before });
    expect(result.writes[1]).toContain("--containers-rollout immediate");
    expect(result.summary).toContain(reason);
  });

  test("keeps configuration warnings out of the decision", async ({ expect }) => {
    const result = await deploy(production(), undefined, { settings: { CONFIG_NOTE: "1" } });
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite("none", stamp(commits.first)) });
  });

  test("prints a bounded single line for unexpected decisions", async ({ expect }) => {
    const settings = { DECISION_OUTPUT: "unexpected\nnotice\r" + "x".repeat(500) + "tail" };
    const result = await deploy(production(), undefined, { settings });
    expect(result).toMatchObject({ exitCode: 1, writes: [] });
    expect(result.stderr.trim()).toMatch(/^Error: unexpected container decision: unexpected notice x{1,200}$/);
  });

  test("logs one summary per application and phase without IDs", async ({ expect }) => {
    const before = [{ [extractor]: [recent[0], rollout("private", "reverted")] }];
    const { stderr } = await deploy({ ...production(), before, after: [healthy, completed] });
    const lines = stderr.split("\n").filter((line) => /^(decision|wait) /.test(line));
    expect(lines).toEqual([
      `decision ${extractor} found=yes read=2 ours=1 newest=${recent[1].created_at} reverted`,
      `decision ${thumbnail} found=no read=0 ours=0 newest=none`,
      ...[extractor, thumbnail].map((name) => `wait ${name} found=yes read=3 ours=1 newest=${new Date(now).toISOString()} completed`),
    ]);
    expect(stderr).not.toContain("private");
  });

  test("distinguishes missing credentials from a request failure", async ({ expect }) => {
    const result = await deploy(production(), undefined, { settings: { CLOUDFLARE_API_TOKEN: "" } });
    expect(result.summary.match(/no API token/g)).toHaveLength(2);
    expect(result.reads).toHaveLength(0);
  });

  test.for(["0", "22"])("reports only account error codes and messages on curl exit %s", async (status, { expect }) => {
    const settings = { CLOUDFLARE_ACCOUNT_ID: "", ACCOUNT_STATUS: status };
    const result = await deploy(production(), undefined, { settings });
    expect(result).toMatchObject({ exitCode: 1, writes: [] });
    expect(result.stderr).toContain('[{"code":42,"message":"refused"},{"code":43,"message":"missing scope"}]');
    expect(result.stderr).not.toContain("private");
  });

  test("CI replaces a manual build from a modified Dockerfile on the same commit", async ({ expect }) => {
    const { repo } = checkout();
    appendFileSync(join(repo, "container/archive-extractor/Dockerfile"), "\nCOPY . .\n");
    const manual = await deploy({ ...production(), output: "Applied changes", after: [completed] }, repo, { settings: { MANUAL: "1" } });
    expect(manual).toMatchObject({ exitCode: 0, writes: everyWrite("immediate", stamp("manual", now)) });
    expect(manual.summary).toContain("manual deploy");
    expect(manual.calls.join()).not.toContain("deployments status");
    const retry = await deploy({ commits: [commits.second], record: recorded(manual), before: [completed] });
    expect(retry.writes[1]).toContain("--containers-rollout immediate");
    expect(retry.summary).toContain("previous deployment was manual");
  });

  test("ignores older rollouts that appear after an upload failure", async ({ expect }) => {
    const { repo, change } = checkout();
    appendFileSync(join(repo, "container/archive-extractor/Dockerfile"), "\nCOPY . .\n");
    change("commit", "-qam", "include sources");
    const before = [{ [extractor]: [recent[0]], [thumbnail]: [recent[0]] }];
    const failed = await deploy({ ...production(), before }, repo, { settings: { DEPLOY_EXIT: "1" } });
    expect(failed.exitCode).toBe(1);
    const retry = await deploy({ commits: [change("rev-parse", "HEAD")], record: recorded(failed), before: [healthy] }, repo);
    expect(retry.writes[1]).toContain("--containers-rollout immediate");
  });

  test("rejects a single rollout just before the recorded start", async ({ expect }) => {
    const before = [{ [extractor]: [rollout("old", "completed", day + 1)], [thumbnail]: [rollout("current")] }];
    const result = await deploy({ ...production(), before });
    expect(result.writes[1]).toContain("--containers-rollout immediate");
  });

  test("replaces a partial deploy followed by a second application rollout two hours later", async ({ expect }) => {
    const failed = await deploy({ commits: [commits.first] }, undefined, { settings: { DEPLOY_EXIT: "1" } });
    expect(failed.exitCode).toBe(1);
    const before = [{ ...completed, [thumbnail]: [rollout("other", "completed", -2 * hour), ...recent] }];
    const retry = await deploy({ commits: [commits.second], record: recorded(failed), before }, undefined, { settings: { NOW: String(now + 3 * hour) } });
    expect(retry.writes[1]).toContain("--containers-rollout immediate");
  });

  test.for(["replaced", "completed"])("rejects two rollouts in the first poll when the first is %s", async (status, { expect }) => {
    const after = [{ ...completed, [extractor]: [rollout("later", "completed", -1000), ...updated(status)] }];
    const result = await deploy({ output: "Applied changes", after });
    expect(result.exitCode).toBe(1);
    expect(counts(result.reads, "after")).toBe(1);
  });

  test("fails when a seen rollout disappears from later answers", async ({ expect }) => {
    const after = [{ ...completed, [extractor]: [rollout("new", "pending", 0)] }, { ...completed, [extractor]: [] }];
    const result = await deploy({ output: "Applied changes", after });
    expect(result.exitCode).toBe(1);
    expect(counts(result.reads, "after")).toBe(120);
  });

  test("waits for a previously seen pending rollout when its page is incomplete", async ({ expect }) => {
    const partial = { result: updated("completed"), result_info: { total_count: 4 } };
    const after = [{ ...completed, [extractor]: updated("pending") }, { ...completed, [extractor]: partial }];
    const result = await deploy({ after });
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("incomplete list (3 of 4)");
  });

  test("accepts the same rollout completing without older history", async ({ expect }) => {
    const after = [{ ...completed, [extractor]: updated("pending") }, { ...completed, [extractor]: [rollout("new", "completed", 0)] }];
    const result = await deploy({ output: "Applied changes", after });
    expect(result.exitCode).toBe(0);
    expect(counts(result.reads, "after")).toBe(2);
    expect(result.stderr).toContain("rollouts complete");
  });

  test("rejects a reverted rollout without older history", async ({ expect }) => {
    const after = [{ ...completed, [extractor]: [rollout("new", "reverted", 0)] }];
    const result = await deploy({ output: "Applied changes", after });
    expect(result.exitCode).toBe(1);
    expect(counts(result.reads, "after")).toBe(1);
  });

  test.for([
    { total_count: 3 }, { total: 3 }, { next_page: 2 }, { next_cursor: "private" }, { total_pages: 2 },
  ])("requires the whole list with pagination metadata %j", async (result_info, { expect }) => {
    const before = [{ ...healthy, [thumbnail]: { result: recent, result_info } }];
    const result = await deploy({ ...production(), before });
    expect(result.writes[1]).toContain("--containers-rollout immediate");
    expect(result.summary).toContain("incomplete list (2 of ");
    expect(result.summary).not.toContain("private");
  });

  test("encodes the account as one URL segment", async ({ expect }) => {
    const settings = { CLOUDFLARE_ACCOUNT_ID: "tenant/name?test#suffix" };
    const result = await deploy(production(), undefined, { settings });
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite("none", stamp(commits.first)) });
    expect(result.stderr + result.summary).not.toContain("tenant");
  });

  test("ignores an external diff when a Dockerfile changed", async ({ expect }) => {
    const { repo, change } = checkout();
    change("config", "diff.external", "/usr/bin/true");
    change("config", "diff.trustExitCode", "true");
    appendFileSync(join(repo, "container/archive-extractor/Dockerfile"), "\nCOPY . .\n");
    change("commit", "-qam", "include sources");
    const result = await deploy(production(), repo);
    expect(result.writes[1]).toContain("--containers-rollout immediate");
  });

  test("disables text conversion when comparing the committed inputs", async ({ expect }) => {
    const result = await deploy(production());
    expect(result.diff.split(" ")).toContain("--no-textconv");
  });

  test("ignores duplicate IDs and tied dates before the recorded deployment", async ({ expect }) => {
    const before = [{ ...healthy, [extractor]: [recent[0], recent[1], recent[0]] }];
    const result = await deploy({ ...production(), before });
    expect(result.writes[1]).toContain("--containers-rollout none");
  });

  test("keeps the record across Worker changes and does not wait", async ({ expect }) => {
    const result = await deploy({ ...production(), output: "Applied changes" });
    const notice = `containers left as they are, unchanged since ${commits.first}`;
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite("none", stamp(commits.first)), summary: notice + "\n" });
    expect(result.stderr).toContain("::notice::" + notice);
    expect(counts(result.reads, "after")).toBe(0);
  });

  test("rerunning the same commit keeps completed rollouts", async ({ expect }) => {
    const record = stamp(commits.second);
    expect(await deploy({ commits: [commits.second], record })).toMatchObject({ exitCode: 0, writes: everyWrite("none", record) });
  });

  test.for<[string, () => Production]>([
    ["an invalid Worker commit", () => ({ commits: ["invalid"] })],
    ["a Worker commit outside main", () => ({ commits: [commits.branch] })],
    ["split traffic", () => ({ commits: [commits.first, commits.second] })],
    ["missing record", () => ({ record: undefined })],
    ["symbolic revision", () => ({ record: stamp("HEAD") })],
    ["invalid commit", () => ({ record: stamp("$(private)") })],
    ["extra record fields", () => ({ record: stamp(commits.first) + ",private=value" })],
    ["removed application", () => ({ record: stamp(commits.first) + ",third" })],
    ["missing application", () => ({ record: stamp(commits.first).split(",").slice(0, 2).join(",") })],
    ["unknown commit", () => ({ record: stamp("f".repeat(40)) })],
    ["commit on another branch", () => ({ record: stamp(commits.branch) })],
    ["two simultaneous rollouts", () => ({ before: [{ ...healthy, [thumbnail]: [rollout("a"), rollout("b")] }] })],
    ["malformed time", () => ({ record: stamp(commits.first).replace(".000Z", "Z") })],
    ["legacy record", () => ({ record: `${commits.first},${extractor}=a,${thumbnail}=b` })],
    ["unreadable rollout date", () => ({ before: [{ ...healthy, [thumbnail]: [{ ...recent[0], created_at: "unknown" }, recent[1]] }] })],
    ["another rollout", () => ({ before: [{ ...healthy, [thumbnail]: updated("completed") }] })],
    ["no new rollout", () => ({ before: [{ ...healthy, [thumbnail]: [recent[0]] }] })],
    ["deployment seven days old", () => ({
      record: stamp(commits.first, now - 7 * day),
      before: [{ [extractor]: [rollout("a", "completed", 7 * day - 1)], [thumbnail]: [rollout("b", "completed", 7 * day - 1)] }],
    })],
    ["rollout beyond the job limit", () => ({ before: [{ ...healthy, [thumbnail]: [rollout("b", "completed", day - hour / 2 - 1)] }] })],
    ...["pending", "progressing", "reverted", "replaced"].map((status): [string, () => Production] =>
      [status, () => ({ before: [{ ...healthy, [thumbnail]: [rollout("current", status), recent[0]] }] })]),
  ])("replaces both applications for %s", async ([, change], { expect }) => {
    const result = await deploy({ ...production(), ...change() });
    expect(result.exitCode).toBe(0);
    expect(result.writes[1]).toContain("--containers-rollout immediate");
    expect(result.stderr).toContain("::notice::containers are replaced: ");
    expect(result.summary).toContain("containers are replaced: ");
    expect(result.stderr + result.summary + result.calls.join()).not.toContain("private");
  });

  test("selects the account without putting the token in the command", async ({ expect }) => {
    const result = await deploy(production(), undefined, { settings: { CLOUDFLARE_ACCOUNT_ID: "" } });
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite("none", stamp(commits.first)) });
    const curl = result.calls.find((call) => call.startsWith("curl "));
    expect(curl).toContain("-H @-");
    expect(curl).not.toContain("token");
  });

  test("replaces when git cannot read the diff", async ({ expect }) => {
    const result = await deploy(production(), undefined, { settings: { DIFF_FAILS: "1" } });
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite() });
    expect(result.summary).toContain("could not compare container inputs");
  });

  test.for([
    "container/Dockerfile", "wrangler.toml", "package-lock.json", ".dockerignore", ".gitattributes",
    "scripts/deploy.sh", "scripts/deploy-containers.ts", "scripts/deploy-order.ts", "rename", "mode",
  ])("checks both commits in a push for changes to %s", async (path, { expect }) => {
    const { repo, change } = checkout();
    if (path === "rename") change("mv", "container/Dockerfile", "other");
    else if (path === "mode") change("update-index", "--chmod=+x", "container/Dockerfile");
    else {
      appendFileSync(join(repo, path), "\n");
      change("add", path);
    }
    change("commit", "-qm", "container change");
    change("commit", "-qm", "other change", "--allow-empty");
    const result = await deploy(production(), repo);
    expect(result.exitCode).toBe(0);
    expect(result.writes[1]).toContain("--containers-rollout immediate");
    expect(result.summary).toContain("container inputs changed");
  });

  test("keeps the containers when a merge restores their original files", async ({ expect }) => {
    const { repo, change } = checkout();
    change("rm", "-q", "container/Dockerfile");
    change("commit", "-qm", "remove Dockerfile");
    const merge = change("commit-tree", commits.second + "^{tree}", "-p", "HEAD", "-p", commits.third, "-m", "restore Dockerfile");
    change("checkout", "-q", "--detach", merge);
    const result = await deploy(production(), repo);
    expect(result.exitCode).toBe(0);
    expect(result.writes[1]).toContain("--containers-rollout none");
  });

  test("records a newly configured application", async ({ expect }) => {
    const { repo, change } = checkout();
    appendFileSync(join(repo, "wrangler.toml"), '\n[[containers]]\nname = "third"\nclass_name = "Third"\nimage = "./container/Dockerfile"\n');
    change("commit", "-qam", "add third application");
    const result = await deploy(production(), repo);
    expect(result.exitCode).toBe(0);
    expect(result.writes[1]).toContain("--containers-rollout immediate");
    expect(result.writes[1]).toContain(",third");
  });

  test("keeps checking beyond three stale reads despite unchanged output", async ({ expect }) => {
    const after = [healthy, healthy, { ...completed, [thumbnail]: [recent[0]] }, { ...completed, [thumbnail]: updated("reverted") }];
    const result = await deploy({ output: unchanged, after });
    expect(result.exitCode).toBe(1);
    expect(counts(result.reads, "after")).toBe(4);
  });

  test("warns after two minutes without a rollout despite unchanged output", async ({ expect }) => {
    const result = await deploy({ output: unchanged, after: [healthy] });
    expect(result.exitCode).toBe(0);
    expect(counts(result.reads, "after")).toBe(13);
    expect(result.summary).toContain(`no new rollout is visible for ${extractor}`);
    expect(result.summary).toContain(thumbnail);
  });

  test.for(["reverted", "another"])("rechecks a completed application while waiting for the other and detects %s", async (kind, { expect }) => {
    const changed = kind === "another" ? [rollout("other", "completed", 0)] : updated("reverted");
    const after = [{ ...completed, [thumbnail]: updated("pending") }, { ...completed, [extractor]: changed }];
    const result = await deploy({ output: "Applied changes", after });
    expect(result.exitCode).toBe(1);
    expect(counts(result.reads, "after")).toBe(2);
  });

  test("remembers a completed rollout when its next read fails", async ({ expect }) => {
    const after = [{ ...completed, [thumbnail]: updated("pending") }, { ...completed, [extractor]: 500 }];
    const result = await deploy({ output: "Applied changes", after });
    expect(result.exitCode).toBe(0);
    expect(counts(result.reads, "after")).toBe(2);
    expect(result.stderr).toContain("rollouts complete");
  });

  test("accepts the final completion when the deadline interrupts a completed application's reread", async ({ expect }) => {
    const pending = { ...completed, [extractor]: updated("pending") };
    const after = [...Array(119).fill(pending), { ...completed, [thumbnail]: "deadline" }];
    const result = await deploy({ after });
    expect(counts(result.reads, "after")).toBe(120);
    expect(result.stderr).toContain(`wait ${thumbnail} found=yes read=unknown`);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Container rollouts complete.");
  });

  test("rejects a new rollout that supersedes a pending rollout during the wait", async ({ expect }) => {
    const after = [
      { [extractor]: updated("pending"), [thumbnail]: updated("completed") },
      { [extractor]: [rollout("other", "completed", 0)], [thumbnail]: updated("completed") },
    ];
    const result = await deploy({ output: "Applied changes", after });
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("another rollout");
  });

  test("warns after two minutes when an application is created without a rollout", async ({ expect }) => {
    const result = await deploy({
      output: `Created application ${thumbnail} (Application ID: b)`,
      after: [{ [extractor]: [rollout("first", "completed", 0)], [thumbnail]: [] }],
    });
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite("immediate", stamp(commits.second, now)) });
    expect(counts(result.reads, "after")).toBe(13);
    expect(result.summary).toContain(`no new rollout is visible for ${thumbnail}`);
  });

  test("accepts rollouts at the start and the 30-minute boundary", async ({ expect }) => {
    const record = stamp(commits.first);
    const before = [{ [extractor]: [rollout("a")], [thumbnail]: [rollout("b", "completed", day - hour / 2)] }];
    expect(await deploy({ ...production(), record, before })).toMatchObject({ exitCode: 0, writes: everyWrite("none", record) });
  });

  test("retries a partial deploy of the same commit", async ({ expect }) => {
    const failed = await deploy({ commits: [commits.first] }, undefined, { settings: { DEPLOY_EXIT: "1" } });
    expect(failed.exitCode).toBe(1);
    const record = recorded(failed);
    const result = await deploy({
      commits: [commits.second], record, before: [{ ...healthy, [extractor]: updated("completed") }],
    });
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite("immediate", stamp(commits.second, now)) });
  });

  test("retries a temporary failure during the wait", async ({ expect }) => {
    const after: Snapshot[] = [{ [extractor]: 503 }, { [extractor]: updated("completed"), [thumbnail]: updated("completed") }];
    const result = await deploy({ commits: [commits.first], output: "Applied changes", after });
    expect(result.exitCode).toBe(0);
    expect(counts(result.reads, "after")).toBe(2);
    expect(result.stderr).not.toContain("::warning::");
    expect(result.stderr).toContain("rollouts complete");
  });

  test("keeps polling missing rollouts after two minutes while another is pending", async ({ expect }) => {
    const after = [...Array(16).fill({ [extractor]: updated("pending") }), completed];
    const result = await deploy({ commits: [commits.first], after });
    expect(result.exitCode).toBe(0);
    expect(counts(result.reads, "after")).toBe(17);
    expect(result.stderr).not.toContain("::warning::");
  });

  test("waits past stale results and every unfinished application", async ({ expect }) => {
    const progress = (status: string) => ({ [extractor]: updated("completed"), [thumbnail]: updated(status) });
    const result = await deploy({ output: "Applied changes", after: [healthy, progress("pending"), progress("progressing"), progress("completed")] });
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite() });
    expect(counts(result.reads, "after")).toBe(4);
    expect(result.stderr).toContain("rollouts complete");
  });

  test.for(["reverted", "replaced"])("fails on a %s rollout even if the other app needs no change", async (status, { expect }) => {
    const result = await deploy({
      output: `├ no changes ${extractor}\n╰ No changes to be made\nApplied changes`,
      after: [{ ...completed, [thumbnail]: updated(status) }],
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("Worker is live");
    expect(counts(result.reads, "after")).toBe(1);
    expect(result.reads).toContain(`after /${extractor}/rollouts`);
  });

  const readFailures: [string, Reply, string][] = [
    ["401", 401, "HTTP 401"],
    ["403", 403, "HTTP 403"],
    ["500", 500, "HTTP 500"],
    ["503", 503, "HTTP 503"],
    ["no response", "offline", "no answer"],
    ["invalid JSON", "invalid json", "unknown form at response (invalid_json)"],
    ["unexpected data", "private data", "unknown form at result (invalid_type)"],
    ["unknown status", [rollout("private-id", "private-value"), rollout("private-id", "private-other")], "unknown form at result.0.status (invalid_value)"],
    ["partial page", { result: recent, result_info: { total_count: 3 } }, "incomplete list (2 of 3)"],
    ["cursor", { result: recent, result_info: { cursor: "private" } }, "incomplete list (2 of at least 3)"],
    ["next page", { result: recent, result_info: { next_page_token: "private" } }, "incomplete list (2 of at least 3)"],
  ];

  test.for(readFailures)("waits on a fresh record when the initial read fails with %s", async ([, reply, reason], { expect }) => {
    const retries = reply === 401 || reply === 403 ? 0 : 2;
    const settings = { NOW: String(now - retries * 10_000) };
    const result = await deploy({ ...production(), before: [{ ...healthy, [thumbnail]: reply }], after: [completed] }, undefined, { settings });
    expect(result).toMatchObject({ exitCode: 0, writes: everyWrite() });
    expect(counts(result.reads, "before")).toBe(1 + retries);
    expect(result.summary).toContain(`could not read rollout history (${reason})`);
    expect(result.stderr).toContain("rollouts complete");
    expect(counts(result.reads, "after")).toBe(1);
    expect(result.stderr + result.summary).not.toMatch(/private|account|result\.1/);
  });

  test.for(readFailures)("warns once when the wait cannot read rollouts with %s", async ([, reply, reason], { expect }) => {
    const result = await deploy({ commits: [commits.first], output: "Applied changes", after: [{ [extractor]: reply }] });
    expect(result.exitCode).toBe(0);
    expect(counts(result.reads, "after")).toBe(reply === 401 || reply === 403 ? 1 : 13);
    expect(result.stderr.match(/::warning::/g)).toHaveLength(1);
    expect(result.summary).toContain(`no new rollout is visible for ${extractor}`);
    expect(result.summary).toContain(reason);
    expect(result.stderr + result.summary).not.toMatch(/private|account|result\.1/);
  });

  test("reports invalid deployment configuration before migrations", async ({ expect }) => {
    const { repo } = checkout();
    appendFileSync(join(repo, "wrangler.toml"), "\n[broken\n");
    const result = await deploy(production(), repo);
    expect(result).toMatchObject({ exitCode: 1, writes: [] });
    expect(result.summary).toContain("Not deployed: pre-deployment checks failed");
    expect(result.stderr).toContain("wrangler.toml");
  });

  test("keeps waiting if only one rollout can be read and it is pending", async ({ expect }) => {
    const result = await deploy({ output: "Applied changes", after: [{ [extractor]: 500, [thumbnail]: updated("pending") }] });
    expect(result.exitCode).toBe(1);
    expect(counts(result.reads, "after")).toBe(120);
  });

  test("reports a failed rollout even if the other read fails", async ({ expect }) => {
    const result = await deploy({ output: "Applied changes", after: [{ [extractor]: 500, [thumbnail]: updated("reverted") }] });
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain(thumbnail);
  });

  test("confirms fresh rollouts on a retry after the initial read failed", async ({ expect }) => {
    const first = await deploy({ ...production(), before: [{ [thumbnail]: 403 }], output: "Applied changes", after: [completed] });
    const retry = await deploy({ commits: [commits.second], record: recorded(first), before: [completed] });
    expect(retry).toMatchObject({ exitCode: 0, writes: everyWrite("none", stamp(commits.second, now)) });
  });

  test("checks the record afresh after a wait warning", async ({ expect }) => {
    const first = await deploy({ output: "Applied changes", after: [{ [extractor]: 403 }] });
    expect(first.summary).toContain("no new rollout is visible");
    const record = recorded(first);
    const before = [{ [extractor]: updated("completed"), [thumbnail]: updated("completed") }];
    const retry = await deploy({ commits: [commits.second], record, before });
    expect(retry).toMatchObject({ exitCode: 0, writes: everyWrite("none", record) });
  });

  test.for(["pending", "offline", 403])("fails at the limit after seeing a pending rollout followed by %s", async (last, { expect }) => {
    const pending = { [extractor]: updated("pending"), [thumbnail]: updated("completed") };
    const result = await deploy({ output: "Applied changes", after: [pending, last === "pending" ? pending : { [extractor]: last }] });
    expect(result.exitCode).toBe(1);
    expect(counts(result.reads, "after")).toBe(120);
    expect(result.deadline).toBe(20 * 60 * 1000);
    expect(result.summary).toContain("did not finish");
    if (last !== "pending") expect(result.summary).toContain(last === 403 ? "HTTP 403" : "no answer");
  });
});
