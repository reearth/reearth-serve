import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

/**
 * Tells scripts/deploy.sh whether this commit may be deployed. Prints "deploy",
 * or "skip" when production runs a newer commit of main. Fails when it cannot
 * find out, and nothing is deployed then.
 *
 * Each deploy stores its commit as a variable of the Worker. Unlike the tag of
 * a version, a variable is still there after a secret changes, which makes a
 * new version of the same code.
 */
const RECORD = "DEPLOYED_COMMIT";
const MAIN = "origin/main";

type Relation = "newer" | "same" | "older" | "unknown";

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function gitTest(...args: string[]): boolean {
  const { status, stderr } = spawnSync("git", args, { encoding: "utf8" });
  if (status === 0 || status === 1) return status === 0;
  throw new Error(`git ${args[0]} failed: ${stderr}`);
}

const isAncestor = (a: string, b: string) => gitTest("merge-base", "--is-ancestor", a, b);

/** Where the deployed commit stands on main, seen from `own`. */
function relationOf(deployed: string | null, own: string): Relation {
  if (!deployed) return "unknown";
  if (deployed === own) return "same";
  const known = spawnSync("git", ["cat-file", "-e", `${deployed}^{commit}`]).status === 0;
  if (!known || !isAncestor(deployed, MAIN)) return "unknown";
  if (isAncestor(own, deployed)) return "newer";
  return isAncestor(deployed, own) ? "older" : "unknown";
}

/** The JSON a wrangler command prints, or null when the Worker was never deployed. */
function wranglerJson(...args: string[]): unknown {
  const { status, stdout, stderr, error } = spawnSync("npx", ["wrangler", ...args, "--json"], { encoding: "utf8" });
  if (error) throw error;
  if (status === 0) {
    try {
      return JSON.parse(stdout);
    } catch {
      // The parser's message quotes the answer, which names the author.
      throw new Error(`wrangler ${args.slice(0, 2).join(" ")} did not answer with JSON`);
    }
  }
  if (/\[code: (10007|10090)\]|has no deployments/.test(stdout + stderr)) return null;
  throw new Error(`wrangler ${args.slice(0, 2).join(" ")} failed: ${stderr}`);
}

type Deployment = { versions: { version_id: string }[] };
type Version = { resources: { bindings: { type: string; name: string; text?: string }[] } };

/** The commit of each version that production runs: more than one while traffic is split. */
function deployedCommits(): (string | null)[] {
  const deployment = wranglerJson("deployments", "status") as Deployment | null;
  if (!deployment) return [];
  return deployment.versions.map(({ version_id }) => {
    const version = wranglerJson("versions", "view", version_id) as Version;
    const record = version.resources.bindings.find((b) => b.type === "plain_text" && b.name === RECORD)?.text;
    return record && /^[0-9a-f]{40}$/.test(record) ? record : null;
  });
}

function report(level: "notice" | "warning" | "error", text: string): void {
  console.error(process.env.GITHUB_ACTIONS ? `::${level}::${text}` : text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

function decide(): "deploy" | "skip" {
  // Without the history every deployed commit would look unknown.
  if (git("rev-parse", "--is-shallow-repository") === "true") throw new Error("the checkout has no history");
  // In a run of a push, actions/checkout sets origin/main to the commit of the
  // run, so a newer deployed commit would look as if it were not on main.
  git("fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const own = git("rev-parse", "HEAD");
  const deployed = deployedCommits().map((commit) => ({ commit, relation: relationOf(commit, own) }));

  const newer = deployed.find(({ relation }) => relation === "newer");
  if (newer) {
    report("notice", `Not deployed: production runs ${newer.commit}, which is newer than ${own}. Nothing was changed.`);
    return "skip";
  }
  if (deployed.length === 0 || deployed.some(({ relation }) => relation === "unknown")) {
    report("warning", `Production does not say which commit of main it runs. Deploying ${own}.`);
  }
  return "deploy";
}

try {
  console.log(decide());
} catch (error) {
  console.error(error);
  report("error", "Not deployed: could not compare this commit with the one production runs. Nothing was changed. Run this job again.");
  process.exitCode = 1;
}
