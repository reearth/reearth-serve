import { execFile, execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, test } from "vitest";

// Runs scripts/deploy.sh itself in a small repository. Only npm and wrangler
// are replaced: they answer from files and write down what they were asked.
const NPX = `#!/bin/sh
if [ "$1" = tsx ]; then shift; exec "$REAL_TSX" "$@"; fi
echo "$*" >> "$FAKE/calls"
case "$*" in
  "wrangler deployments status --json") file=status ;;
  "wrangler versions view "*) file=$4 ;;
  "wrangler deploy "*) echo "No changes to be made"; exit 0 ;;
  *) exit 0 ;;
esac
if [ -f "$FAKE/$file" ]; then cat "$FAKE/$file"; else cat "$FAKE/error" >&2; exit 1; fi
`;

let root: string;
let commits: { first: string; second: string; third: string; branch: string };

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: join(root, "repo"),
    encoding: "utf8",
  }).trim();

function commit(message: string): string {
  git("commit", "-q", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "deploy-order-"));
  mkdirSync(join(root, "repo/scripts"), { recursive: true });
  mkdirSync(join(root, "bin"));
  for (const file of ["scripts/deploy.sh", "scripts/deploy-order.ts", "wrangler.toml"]) {
    cpSync(resolve(file), join(root, "repo", file));
  }
  writeFileSync(join(root, "bin/npx"), NPX);
  writeFileSync(join(root, "bin/npm"), "#!/bin/sh\n");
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

type Production = { commits?: (string | undefined)[]; error?: string; status?: string };

/** Deploys the second commit of three while production runs the given commits. */
async function deploy({ commits: running = [], error, status }: Production, source = join(root, "repo")) {
  const fake = mkdtempSync(join(root, "fake-"));
  // deploy.sh edits wrangler.toml while it runs, so each case has its own copy.
  const repo = join(fake, "repo");
  cpSync(source, repo, { recursive: true });
  if (error) writeFileSync(join(fake, "error"), error);
  else writeFileSync(join(fake, "status"), status ?? JSON.stringify({ versions: running.map((_, i) => ({ version_id: `v${i}` })) }));
  running.forEach((text, i) => {
    const bindings = [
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
    CLOUDFLARE_KV_NAMESPACE_ID: "kv",
    CLOUDFLARE_D1_DATABASE_ID: "d1",
    CLOUDFLARE_R2_BUCKET_NAME: "r2",
  };
  const { exitCode, stderr } = await new Promise<{ exitCode: unknown; stderr: string }>((done) => {
    execFile("bash", ["scripts/deploy.sh"], { cwd: repo, env }, (failure, _, stderr) =>
      done({ exitCode: failure ? failure.code : 0, stderr }),
    );
  });
  const read = (file: string) => (existsSync(join(fake, file)) ? readFileSync(join(fake, file), "utf8") : "");
  const writes = read("calls")
    .split("\n")
    .filter((call) => /migrations apply|wrangler deploy /.test(call));
  return { exitCode, stderr, writes, summary: read("summary") };
}

const everyWrite = () => [
  "wrangler d1 migrations apply reearth-serve --remote",
  `wrangler deploy --containers-rollout immediate --var DEPLOYED_COMMIT:${commits.second}`,
];

describe.concurrent("deploy.sh", { timeout: 30_000 }, () => {
  test("changes nothing when production runs a newer commit, and says so", async ({ expect }) => {
    const result = await deploy({ commits: [commits.third] });
    expect(result).toMatchObject({ exitCode: 0, writes: [] });
    expect(result.summary).toContain(`Not deployed: production runs ${commits.third}`);
    expect(result.stderr).toContain("::notice::Not deployed");
  });

  test("changes nothing when a newer commit has a part of the traffic", async ({ expect }) => {
    expect(await deploy({ commits: [commits.first, commits.third] })).toMatchObject({ exitCode: 0, writes: [] });
  });

  test("migrates, then deploys over an older commit and records its own", async ({ expect }) => {
    expect(await deploy({ commits: [commits.first] })).toMatchObject({ exitCode: 0, writes: everyWrite(), summary: "" });
  });

  test("deploys the same commit again", async ({ expect }) => {
    expect(await deploy({ commits: [commits.second] })).toMatchObject({ exitCode: 0, writes: everyWrite(), summary: "" });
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
    const result = await deploy(production());
    expect(result).toMatchObject({ exitCode: 1, writes: [] });
    expect(result.summary).toContain("Not deployed: could not compare");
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
