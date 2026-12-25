import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("a test run never uses the developer's own CLI login", () => {
  const dir = process.env.REEARTH_SERVE_CONFIG_DIR;
  expect(dir).toBeTruthy();
  expect(dir).not.toBe(join(homedir(), ".config", "reearth-serve"));
});
