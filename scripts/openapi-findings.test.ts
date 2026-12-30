import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

let repo: string;

const document = (codes: Record<string, number>) => JSON.stringify({ openapi: "3.1.0", "x-error-codes": codes });

/** Prints the findings between a commit with `name_taken` and `head`, with a stand-in for oasdiff. */
function findings(report: string, exit: number, head = document({ name_taken: 409 }), base = "HEAD") {
  writeFileSync(join(repo, "docs/openapi.json"), head);
  writeFileSync(join(repo, "report"), report);
  writeFileSync(join(repo, "oasdiff"), `#!/bin/sh\ncat report\nexit ${exit}\n`, { mode: 0o755 });
  const { status, stdout } = spawnSync("bash", ["scripts/openapi-findings.sh", base], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, OASDIFF: "./oasdiff" },
  });
  return { status, stdout };
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "openapi-findings-"));
  mkdirSync(join(repo, "docs"));
  mkdirSync(join(repo, "scripts"));
  for (const file of ["scripts/openapi-findings.sh", "scripts/openapi-changes.ts", "package.json"]) cpSync(file, join(repo, file));
  writeFileSync(join(repo, "docs/openapi.json"), document({ name_taken: 409 }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

test("prints nothing without a finding", () => {
  expect(findings("[]", 0)).toEqual({ status: 0, stdout: "" });
});

test("prints the findings of both comparisons, each on one line", () => {
  const report = JSON.stringify([
    { id: "removed", operation: "GET", path: "/a", text: "removed\r::error::'x'" },
    { id: "security", text: "changed" },
  ]);
  expect(findings(report, 1, document({ name_taken: 400 }))).toEqual({
    status: 0,
    stdout: "[removed] GET /a removed ::error::'x'\n[security]   changed\nname_taken changed from 409 to 400\n",
  });
});

test.for([
  ["a failed oasdiff", "[]", 2],
  ["findings without a finding", "[]", 1],
  ["no report", "", 0],
  ["a broken report", "[{", 1],
  ["two reports", "[][]", 0],
  ["a report of another kind", "{}", 0],
] as const)("fails after %s", ([, report, exit]) => {
  expect(findings(report, exit).status).not.toBe(0);
});

test("fails when either document cannot be read", () => {
  expect(findings("[]", 0, "{").status).not.toBe(0);
  expect(findings("[]", 0, undefined, "0".repeat(40)).status).not.toBe(0);
  expect(findings("[]", 0, undefined, "").status).not.toBe(0);
});
