import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FOLDER = "docs/api-breaks";
const BREAKS = "What breaks";
const CLIENTS = "What clients must do";
const FINDINGS = "Findings";

type Acceptance = { path: string; hasWords: boolean; findings: string[] };

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });

// Markdown can end a line at a control character, and the rest would then leave the code block.
const clean = (text: string) => text.replace(/\p{Cc}/gu, " ");
const lines = (text: string) => text.split("\n").map((line) => clean(line).trimEnd()).filter(Boolean);
const codeBlock = (items: string[]) => items.map((item) => `    ${item}`).join("\n");

const draft = (findings: string[]) => `## ${BREAKS}

<!-- What stops working, in words. -->

## ${CLIENTS}

<!-- What to change, and who has to. -->

## ${FINDINGS}

\`\`\`text
${findings.join("\n")}
\`\`\``;

function parse(path: string, text: string): Acceptance {
  const sections = new Map<string, string[]>();
  let section: string[] = [];
  for (const line of lines(text)) {
    if (line.startsWith("```")) continue;
    const heading = /^## +(.+)/.exec(line)?.[1];
    if (heading) sections.set(heading, (section = []));
    else section.push(line);
  }
  const hasWords = [BREAKS, CLIENTS].every((heading) => {
    const content = (sections.get(heading) ?? []).join("\n");
    return /\p{L}/u.test(content.replace(/<!--[^]*?(-->|$)/g, ""));
  });
  return { path, hasWords, findings: sections.get(FINDINGS) ?? [] };
}

/** What `base` does not have. A changed file, or one that only has a new name, is an old decision and accepts nothing. */
function newEntries(base: string) {
  const files: Acceptance[] = [];
  const others: string[] = [];
  const added = git("diff", "--raw", "-z", "--diff-filter=A", "--find-renames=100%", base, "HEAD", "--", FOLDER);
  for (const [, mode, path] of added.matchAll(/:\d+ (\d+) \w+ \w+ \w\0([^\0]+)\0/g)) {
    if (path === `${FOLDER}/README.md`) continue;
    const name = clean(path);
    // The diff of a link or a submodule does not show the text behind it.
    if (mode.startsWith("100")) files.push(parse(name, git("show", `HEAD:${path}`)));
    else others.push(name);
  }
  return { files, others };
}

/** What is wrong, as Markdown. Empty when the new files accept exactly the findings. */
function problems(findings: string[], { files, others }: ReturnType<typeof newEntries>): string[] {
  const open = [...findings];
  const unmatched: string[] = [];
  for (const { path, findings: accepted } of files) {
    for (const line of accepted) {
      const index = open.indexOf(line);
      if (index === -1) unmatched.push(`${path}: ${line}`);
      else open.splice(index, 1);
    }
  }
  const wordless = files.filter((file) => !file.hasWords).map((file) => file.path);

  const found: string[] = [];
  if (open.length) {
    found.push(
      `Breaking changes that nobody accepted: ${open.length}. Undo them. If they are intended, ` +
        (files.length
          ? `add these lines to the findings of a file that this pull request adds in \`${FOLDER}/\`:`
          : `add this file to \`${FOLDER}/\` under a new name and replace the two comments with words:`),
      codeBlock(files.length ? open : draft(open).split("\n")),
    );
  }
  if (unmatched.length) found.push("Accepted lines that match no breaking change. Remove them:", codeBlock(unmatched));
  if (wordless.length) {
    found.push(`Files that do not say in words what breaks (\`## ${BREAKS}\`) and what to do (\`## ${CLIENTS}\`). Add it:`, codeBlock(wordless));
  }
  if (others.length) found.push("These are not regular files, so they accept nothing. Remove them:", codeBlock(others));
  return found;
}

const [command, file, base] = process.argv.slice(2);
if (command === "draft" && file) {
  const findings = lines(readFileSync(file, "utf8"));
  if (findings.length) {
    console.log(draft(findings));
  } else {
    console.error("There is nothing to accept: the check found no breaking change.");
    process.exitCode = 1;
  }
} else if (command === "check" && file && base) {
  const found = problems(lines(readFileSync(file, "utf8")), newEntries(base));
  if (found.length) {
    console.log(["### This pull request cannot be merged yet", ...found, `Only files that \`main\` does not have count. See \`${FOLDER}/README.md\`.`].join("\n\n"));
    console.error("The breaking changes and the files that accept them do not match. The summary of this run says what to do.");
    process.exitCode = 1;
  }
} else {
  throw new Error("Usage: openapi-breaks.ts check <findings> <base commit> | draft <findings>");
}
