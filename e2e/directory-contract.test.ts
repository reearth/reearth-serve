import { describe, test } from "vitest";
import { contractRules } from "./directory-contract";
import { loadDirectoryFixture } from "./directory-fixture";

describe("the external directory contract", () => {
  test.each(contractRules(loadDirectoryFixture()))("$name", ({ check }) => check());
});
