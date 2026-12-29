import { posix, win32 } from "node:path";
import { expect, test } from "vitest";
import { requireNamesInside } from "./listed-names";

const check = (path: typeof posix, dest: string, name: string) =>
  () => requireNamesInside(dest, [{ path: "good" }, { path: name }], undefined, path);

const OUTSIDE = ["", ".", "..", "../x", "a/..", "a/../../x", "/x", "x/", "a/b/"];
const INSIDE = ["x", "a/b", "a..b", "...", "..a", ".../x", "a/../b", " "];

test.each(["/dest", "/dest/", "dest", ".", "", "..", "/"])("names below %j", (dest) => {
  // Nothing lies above the root, so ".." in front of a name changes nothing there.
  const refused = dest === "/" ? OUTSIDE.filter(name => !name.endsWith("../x")) : OUTSIDE;
  for (const name of refused) expect(check(posix, dest, name), name).toThrow(JSON.stringify(name));
  for (const name of [...INSIDE, "a\\b", "..\\x", "C:x"]) expect(check(posix, dest, name), name).not.toThrow();
});

test("a name for the destination itself is refused when that is the root", () => {
  const atRoot = { ...posix, resolve: (...paths: string[]) => posix.resolve("/", ...paths) };
  for (const name of ["", ".", "a/.."]) expect(check(atRoot, ".", name), name).toThrow(JSON.stringify(name));
  expect(check(atRoot, ".", "x")).not.toThrow();
});

test("a folder whose name starts with that of the destination is outside", () => {
  expect(check(posix, "/dest", "../dest2/x")).toThrow();
});

test.each(["C:\\dest", "C:/dest/", "dest", "\\\\server\\share\\dest"])("Windows names below %j", (dest) => {
  const drives = ["C:x", "D:x", "D:\\x", "\\x", "//server/share/x", "\\\\.\\COM1", "//./COM1"];
  for (const name of [...OUTSIDE, "..\\x", "a\\..\\..\\x", ...drives]) expect(check(win32, dest, name), name).toThrow(JSON.stringify(name));
  for (const name of [...INSIDE, "a\\b"]) expect(check(win32, dest, name), name).not.toThrow();
  expect(check(win32, dest, "x\\")).toThrow();
});

test("a drive without a slash as the destination means its root", () => {
  const inWork = { ...win32, resolve: (...paths: string[]) => win32.resolve("C:\\work", ...paths) };
  expect(inWork.resolve("C:")).toBe("C:\\work");
  expect(check(inWork, "C:", "x")).not.toThrow();
  expect(check(inWork, "C:", "D:x")).toThrow();
});

test.each(["COM1", "sub/NUL", "aux.txt"])("the device name %s is an ordinary file below a Windows folder", (name) => {
  expect(check(win32, "C:\\dest", name)).not.toThrow();
  expect(win32.toNamespacedPath(win32.join("C:\\dest", name))).toBe(`\\\\?\\C:\\dest\\${name.replace("/", "\\")}`);
});
