import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extensions(document: unknown) {
  if (!isObject(document) || typeof document.openapi !== "string") {
    throw new Error("Expected an OpenAPI document");
  }

  // Set the top-level x-error-codes extension to ERROR_CODES from shared/api.ts, e.g. {"name_taken": 409}.
  const statuses = document["x-error-codes"];
  const codes = new Map<string, number>();
  if (statuses !== undefined) {
    if (!isObject(statuses) || Object.keys(statuses).length === 0) {
      throw new Error("Expected a nonempty x-error-codes map");
    }
    for (const [code, status] of Object.entries(statuses)) {
      if (!code.trim() || typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599) {
        throw new Error(`Invalid x-error-codes entry for ${JSON.stringify(code)}`);
      }
      codes.set(code, status);
    }
  }

  const lists = new Map<string, Set<string>>();
  function visit(node: unknown, path: string) {
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      const pointer = `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      if (key === "x-extensible-enum") {
        if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
          throw new Error(`Expected a list of strings at ${pointer}`);
        }
        lists.set(pointer, new Set(value));
      } else {
        visit(value, pointer);
      }
    }
  }
  visit(document, "");
  return { lists, codes };
}

export function compareExtensions(base: unknown, head: unknown): string[] {
  const before = extensions(base);
  const after = extensions(head);
  if (before.codes.size && !after.codes.size) throw new Error("Missing x-error-codes map");

  const findings: string[] = [];
  for (const [path, values] of before.lists) {
    const current = after.lists.get(path);
    for (const value of values) {
      if (!current?.has(value)) findings.push(`${path} removed ${JSON.stringify(value)}`);
    }
  }
  for (const [code, status] of before.codes) {
    const current = after.codes.get(code);
    if (current === undefined) findings.push(`${code} removed (was ${status})`);
    else if (current !== status) findings.push(`${code} changed from ${status} to ${current}`);
  }
  return findings;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) throw new Error("Usage: node scripts/openapi-changes.ts <base.json> <head.json>");
  const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
  for (const finding of compareExtensions(read(base), read(head))) console.log(finding);
}
