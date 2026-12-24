import { afterEach, describe, expect, test } from "vitest";
import { contractRules } from "./directory-contract";
import { directoryControl, FAULTS, type Fault } from "./directory-control";
import { loadDirectoryFixture } from "./directory-fixture";

const fixture = loadDirectoryFixture();
const control = directoryControl(fixture.origin);

async function brokenRules(): Promise<string[]> {
  const broken: string[] = [];
  for (const { name, check } of contractRules(fixture)) {
    try {
      await check();
    } catch {
      broken.push(name);
    }
  }
  return broken;
}

describe("the contract suite", () => {
  afterEach(() => control.setFault(null));

  test("passes against a directory without a fault", async () => {
    expect(await brokenRules()).toEqual([]);
  });

  test("has a fault for every rule except the checks of the fixture itself", () => {
    const covered = new Set<string>(Object.values(FAULTS).flat());
    const uncovered = contractRules(fixture).map(({ name }) => name).filter((name) => !covered.has(name));
    expect(uncovered.filter((name) => !name.startsWith("the fixture's "))).toEqual([]);
  });

  test.each(Object.keys(FAULTS) as Fault[])("reports a directory that %s", async (fault) => {
    await control.setFault(fault);
    expect(await brokenRules()).toEqual(expect.arrayContaining([...FAULTS[fault]]));
  });
});
