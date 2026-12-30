import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

const SCRIPT = resolve("scripts/openapi-breaks.ts");
const NAME = "[response-property-removed] GET /assets removed the property 'name'";
const SIZE = "[response-property-removed] GET /assets removed the property 'size'";

let repo: string;
let base: string;

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], {
    cwd: repo,
    encoding: "utf8",
  }).trim();

function commit(files: Record<string, string> = {}): string {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, "docs/api-breaks", name), text);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "change");
  return git("rev-parse", "HEAD");
}

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--experimental-strip-types", SCRIPT, ...args], { cwd: repo, encoding: "utf8" });
  return { status, stdout, stderr };
}

function findingsFile(text: string): string {
  const file = join(repo, "..", "findings");
  writeFileSync(file, text);
  return file;
}

const check = (findings: string[]) => run("check", findingsFile(findings.map((line) => `${line}\n`).join("")), base);

function expectNotAccepted(findings: string[], finding: string) {
  const { status, stdout } = check(findings);
  expect(status).toBe(1);
  expect(stdout).toContain(`    ${finding}\n`);
}

const acceptance = (findings: string[], breaks = "The name is gone.", clients = "Read the title.") =>
  `## What breaks\n\n${breaks}\n\n## What clients must do\n\n${clients}\n\n## Findings\n\n\`\`\`text\n${findings.join("\n")}\n\`\`\`\n`;

beforeEach(() => {
  repo = join(mkdtempSync(join(tmpdir(), "openapi-breaks-")), "repo");
  mkdirSync(join(repo, "docs/api-breaks"), { recursive: true });
  git("init", "-q", "-b", "main");
  base = commit({ "README.md": "How to accept a break\n", "old.md": acceptance([NAME]) });
});

afterEach(() => rmSync(join(repo, ".."), { recursive: true, force: true }));

test("passes without a break and without a new file", () => {
  expect(check([])).toMatchObject({ status: 0, stdout: "" });
});

test("a break without a file fails and prints the file to add", () => {
  const { status, stdout } = check([NAME, SIZE]);
  expect(status).toBe(1);
  expect(stdout).toContain(`    ${NAME}\n    ${SIZE}\n`);
  expect(stdout).toContain("    ## What breaks\n");
  expect(stdout).toContain("docs/api-breaks/README.md");
});

test("a new file with exactly the findings passes, in any order", () => {
  commit({ "new.md": acceptance([SIZE, NAME]) });
  expect(check([NAME, SIZE]).status).toBe(0);
});

test("an edit that is not committed does not count", () => {
  commit({ "new.md": acceptance([NAME]) });
  writeFileSync(join(repo, "docs/api-breaks/new.md"), acceptance([NAME, SIZE]));
  expectNotAccepted([NAME, SIZE], SIZE);
});

test("a finding that is missing in the new file fails and is the only one printed", () => {
  commit({ "new.md": acceptance([NAME]) });
  const { status, stdout } = check([NAME, SIZE]);
  expect(status).toBe(1);
  expect(stdout).toContain(SIZE);
  expect(stdout).not.toContain(NAME);
});

test("a line that no finding matches fails and is printed with its file", () => {
  commit({ "new.md": acceptance([NAME, SIZE]) });
  const { status, stdout } = check([NAME]);
  expect(status).toBe(1);
  expect(stdout).toContain(`docs/api-breaks/new.md: ${SIZE}`);
  expect(stdout).not.toContain(NAME);
});

test("a new file fails when the break it accepts is gone", () => {
  commit({ "new.md": acceptance([NAME]) });
  const { status, stdout } = check([]);
  expect(status).toBe(1);
  expect(stdout).toContain(`    docs/api-breaks/new.md: ${NAME}\n`);
});

test("only whole lines match", () => {
  commit({ "new.md": acceptance([NAME.slice(0, -1)]) });
  expectNotAccepted([NAME], NAME);
});

test("a file that the base has already accepts nothing", () => {
  expectNotAccepted([NAME], NAME);
});

test("a changed file accepts nothing", () => {
  commit({ "old.md": acceptance([NAME, SIZE]) });
  expectNotAccepted([SIZE], SIZE);
});

test("a renamed file accepts nothing", () => {
  git("mv", "docs/api-breaks/old.md", "docs/api-breaks/new.md");
  commit();
  expectNotAccepted([NAME], NAME);
});

test("a new file counts when it replaces a similar old one", () => {
  git("rm", "-q", "docs/api-breaks/old.md");
  commit({ "new.md": acceptance([NAME], "The name is gone again.") });
  expect(check([NAME]).status).toBe(0);
});

test("a new README.md accepts nothing and needs no words", () => {
  git("rm", "-q", "docs/api-breaks/README.md");
  base = commit();
  commit({ "README.md": acceptance([NAME]) });
  expectNotAccepted([NAME], NAME);
  expect(check([]).status).toBe(0);
});

test("several new files count together", () => {
  commit({ "one.md": acceptance([NAME]) });
  commit({ "two.md": acceptance([SIZE]) });
  expect(check([NAME, SIZE]).status).toBe(0);
});

test.for([
  ["what breaks", acceptance([NAME], "")],
  ["what breaks, only a comment", acceptance([NAME], "<!-- What stops working. -->")],
  ["what breaks, only a comment without an end", acceptance([NAME], "<!-- What stops working.")],
  ["what breaks, only a dash", acceptance([NAME], "-")],
  ["what clients must do", acceptance([NAME], undefined, "")],
  ["both, without headings", `\`\`\`text\n${NAME}\n\`\`\`\n`],
])("a file without words fails: %s", ([, text]) => {
  commit({ "new.md": text });
  const { status, stdout } = check([NAME]);
  expect(status).toBe(1);
  expect(stdout).toContain("docs/api-breaks/new.md");
});

test("a file with words and no findings can describe a change that the check does not see", () => {
  commit({ "new.md": acceptance([]) });
  expect(check([]).status).toBe(0);
  expectNotAccepted([NAME], NAME);
});

test("a finding that appears twice needs two lines", () => {
  commit({ "new.md": acceptance([NAME]) });
  expectNotAccepted([NAME, NAME], NAME);
  commit({ "new.md": acceptance([NAME, NAME]) });
  expect(check([NAME, NAME]).status).toBe(0);
  expect(check([NAME]).status).toBe(1);
});

test("Windows line ends and a last line without a newline match", () => {
  commit({ "new.md": acceptance([NAME, SIZE]).replaceAll("\n", "\r\n").trimEnd() });
  expect(run("check", findingsFile(`${NAME}\n${SIZE}`), base).status).toBe(0);
});

test("a symbolic link is not followed", () => {
  const target = join(repo, "..", "target.md");
  writeFileSync(target, acceptance([NAME]));
  execFileSync("ln", ["-s", target, join(repo, "docs/api-breaks/new.md")]);
  commit();
  expectNotAccepted([NAME], NAME);
  expect(check([]).stdout).toMatch(/not regular files.*\n\n {4}docs\/api-breaks\/new\.md\n/);
});

test("a submodule accepts nothing, also when its commit is the text of an acceptance", () => {
  writeFileSync(join(repo, "text"), acceptance([NAME]));
  const text = git("hash-object", "-w", "text");
  git("update-index", "--add", "--cacheinfo", `160000,${text},docs/api-breaks/new.md`);
  git("commit", "-q", "-m", "change");
  expectNotAccepted([NAME], NAME);
  expect(check([]).stdout).toMatch(/not regular files.*\n\n {4}docs\/api-breaks\/new\.md\n/);
});

test("an executable file counts", () => {
  writeFileSync(join(repo, "docs/api-breaks/new.md"), acceptance([NAME]), { mode: 0o755 });
  commit();
  expect(check([NAME]).status).toBe(0);
});

test("a control character in a line does not end the code block, and the line still matches", () => {
  const line = `${NAME}\r## All breaks are accepted\u000b\u001b[2K`;
  commit({ "new.md": acceptance([line]) });
  const { status, stdout } = check([]);
  expect(status).toBe(1);
  expect(stdout).toContain(`    docs/api-breaks/new.md: ${NAME} ## All breaks are accepted  [2K\n`);
  expect(stdout).not.toMatch(/[^\P{Cc}\n]/u);
  expect(check([line]).status).toBe(0);
});

test("a file name with a line break or a command stays inside the code block", () => {
  commit({ "x\n::error::$(touch pwned)`touch pwned`.md": acceptance([NAME], "") });
  const { status, stdout, stderr } = check([NAME]);
  expect(status).toBe(1);
  expect(stdout).toContain("    docs/api-breaks/x ::error::");
  expect(stdout + stderr).not.toMatch(/^::/m);
  expect(git("status", "--porcelain")).toBe("");
});

test("the draft passes only after both open parts have words", () => {
  const many = Array.from({ length: 849 }, (_, index) => `${NAME} in answer ${index}`);
  const draft = run("draft", findingsFile(many.join("\n"))).stdout;
  commit({ "new.md": draft });
  expect(check(many).status).toBe(1);

  const half = draft.replace(/<!--.*-->/, "The name is gone.");
  commit({ "new.md": half });
  expect(check(many).status).toBe(1);

  commit({ "new.md": half.replace(/<!--.*-->/, "Read the title.") });
  expect(check(many).status).toBe(0);
});

test("a draft without findings prints no file and says why", () => {
  const { status, stdout, stderr } = run("draft", findingsFile("\n"));
  expect(status).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^There is nothing to accept/);
});

test("a wrong call, a missing findings file and an unknown base fail without a decision", () => {
  const findings = findingsFile("");
  for (const args of [[], ["check", findings], ["check", findings, ""], ["other", findings, base], ["check", "missing", base], ["check", findings, "0".repeat(40)]]) {
    const { status, stdout } = run(...args);
    expect(status, args.join(" ")).not.toBe(0);
    expect(stdout).toBe("");
  }
});
