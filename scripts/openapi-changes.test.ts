import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compareExtensions } from "./openapi-changes";

const spec = { openapi: "3.1.0" };
const codes = { ...spec, "x-error-codes": { name_taken: 409, invalid: 400 } };
const list = (values: unknown) => ({ "x-extensible-enum": values });

test("the CLI prints a value removed between two OpenAPI files", ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "openapi-changes-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, "base.json");
  const head = join(dir, "head.json");
  const document = (values: string[]) => JSON.stringify({ ...spec, components: { schemas: { Status: list(values) } } });
  writeFileSync(base, document(["pending", "ready"]));
  writeFileSync(head, document(["ready"]));

  const args = ["--experimental-strip-types", "scripts/openapi-changes.ts", base, head];
  const stdout = execFileSync(process.execPath, args, { encoding: "utf8" });
  expect(stdout).toBe('/components/schemas/Status/x-extensible-enum removed "pending"\n');
});

test("reports values removed from nested lists by JSON Pointer, including array positions", () => {
  const base = { ...spec, paths: { "/a~b": [list(["old", "kept"]), list(["other"])] } };
  const next = { ...spec, paths: { "/a~b": [list(["kept", "new"]), list([])] } };
  expect(compareExtensions(base, next)).toEqual([
    '/paths/~1a~0b/0/x-extensible-enum removed "old"',
    '/paths/~1a~0b/1/x-extensible-enum removed "other"',
  ]);
});

test("a moved list counts as removal at its old path, even if all values survive elsewhere", () => {
  expect(compareExtensions({ ...spec, before: list(["a"]) }, { ...spec, after: list(["a"]) }))
    .toEqual(['/before/x-extensible-enum removed "a"']);
});

test("allows reordered and added values, new lists and new error codes", () => {
  expect(compareExtensions({ ...spec, ...list(["a", "b"]) }, { ...codes, ...list(["b", "c", "a"]) })).toEqual([]);
  expect(compareExtensions(codes, {
    ...spec, added: list(["b"]), "x-error-codes": { ...codes["x-error-codes"], missing: 404 },
  })).toEqual([]);
});

test("reports both a removed error code and a changed status", () => {
  expect(compareExtensions(codes, { ...spec, "x-error-codes": { invalid: 422 } })).toEqual([
    "name_taken removed (was 409)",
    "invalid changed from 400 to 422",
  ]);
});

test("documents can predate x-error-codes, but the map cannot disappear", () => {
  expect(compareExtensions(spec, spec)).toEqual([]);
  expect(() => compareExtensions(codes, spec)).toThrow(/x-error-codes/);
});

test.for([null, [400], {}, { " ": 400 }, { bad: "400" }, { bad: 399 }, { bad: 600 }, { bad: 400.5 }])(
  "rejects a malformed x-error-codes map in either document (%j)", (value) => {
    const invalid = { ...spec, "x-error-codes": value };
    expect(() => compareExtensions(invalid, codes)).toThrow(/x-error-codes/);
    expect(() => compareExtensions(spec, invalid)).toThrow(/x-error-codes/);
  },
);

test.for([null, "a", [1], { value: "a" }])("rejects a malformed open list (%j)", (value) => {
  const invalid = { ...spec, ...list(value) };
  expect(() => compareExtensions(invalid, spec)).toThrow(/x-extensible-enum/);
  expect(() => compareExtensions(spec, invalid)).toThrow(/x-extensible-enum/);
});

test("rejects unreadable documents", () => {
  expect(() => compareExtensions(null, spec)).toThrow(/OpenAPI/);
  expect(() => compareExtensions(spec, {})).toThrow(/OpenAPI/);
});
