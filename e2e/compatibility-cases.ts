import { readFileSync } from "node:fs";

const text = readFileSync(new URL("./compatibility.ndjson", import.meta.url), "utf8");
export const cases = text.trimEnd().split("\n").map(line => JSON.parse(line));

export function retiredLines(rows: typeof cases) {
  const retired = new Set<number>();
  for (const [i, { kind, input, expected }] of rows.entries()) {
    if (kind !== "retired") continue;
    const n = input?.line;
    if (!Number.isInteger(n) || n < 1 || n > i || rows[n - 1].kind === "retired" || typeof expected !== "string" || !expected.trim())
      throw Error(`Invalid retirement on line ${i + 1}. Name an earlier case and give a reason.`);
    retired.add(n);
  }
  return retired;
}
export const retired = retiredLines(cases);
