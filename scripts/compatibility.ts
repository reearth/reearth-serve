import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";

const path = "e2e/compatibility.ndjson";
const base = process.argv[2];
if (!base) throw Error("Supply the base commit to compare with.");
const git = (...args: string[]) => execFileSync("git", args, { maxBuffer: Infinity });
if (!lstatSync(path).isFile()) throw Error(`${path} must be an ordinary file.`);
const current = readFileSync(path);

// Only the first addition has no earlier file. A missing base commit is an error.
if (git("ls-tree", "--name-only", base, "--", path).length) {
  const previous = git("show", `${base}:${path}`);
  let line = 1;
  for (let i = 0; i < previous.length; i++) {
    if (current[i] !== previous[i]) {
      throw Error(`${path} differs from the base at line ${line}. If you did not change it, merge main and put your new lines after those of main. To stop supporting a form, see CONTRIBUTING.md.`);
    }
    if (previous[i] === 10) line++;
  }
}

const text = current.toString("utf8");
if (!text.endsWith("\n") || text.includes("\r")) throw Error(`${path} needs LF after every line, including the last, and no CR.`);
const lines = text.slice(0, -1).split("\n");
if (lines.some(line => !line.trim()) || new Set(lines).size !== lines.length) {
  throw Error("Keep one distinct compatibility case per line. Remove blank or duplicate lines.");
}
