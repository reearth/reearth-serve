import { describe, expect, test } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { createLocatorBuilder } from "./locator";
import { createSurvey } from "./table";
import { writeZip } from "../../adapters/memory/zip";
import { scanView } from "./views";
import { locateDirectory, readRecords } from "./zip/directory";

describe("locator", () => {
  test("answers every record of a path, the last in the directory first, and nothing for a path it never saw", () => {
    const builder = createLocatorBuilder(5000);
    for (let i = 0; i < 4998; i++) builder.add(`dir/${i}`, i * 60);
    builder.add("dir/7", 0xffff_fff0);
    const locator = builder.build();
    expect([...locator.candidates("dir/7")]).toEqual([0xffff_fff0, 7 * 60]);
    expect([...locator.candidates("dir/4997")]).toEqual([4997 * 60]);
    expect([...locator.candidates("absent")]).toEqual([]);
  });

  test("an empty locator has no candidates", () => {
    expect([...createLocatorBuilder(0).build().candidates("a")]).toEqual([]);
  });

  test("counts the records that share a hash with a later one, and knows the longest path", () => {
    const builder = createLocatorBuilder(5, 1);
    for (const [i, path] of ["a", "b", "a", "long", "a"].entries()) builder.add(path, i);
    expect(builder.build()).toMatchObject({ shadowed: 2, longestPath: 4 });
  });
});

test("a lookup whose hash names many other records gives up on them and reads the directory once", async () => {
  const storage = new MemoryFileStorage();
  const bytes = writeZip(Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, data: new Uint8Array(i) })));
  await storage.put("a.zip", new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
  const located = await locateDirectory(storage, "a.zip", bytes.byteLength);
  if (!located.ok) throw new Error(located.reason);
  const offsets: number[] = [];
  const survey = createSurvey("a.zip");
  await readRecords(storage, "a.zip", located.directory, (record) => {
    offsets.push(record.directoryOffset);
    survey.observe(record);
  });
  let reads = 0;
  const get = storage.get.bind(storage);
  storage.get = (key, range) => {
    reads++;
    return get(key, range);
  };
  const directory = { ...located.directory, bytesFromTail: null };
  const view = scanView(storage, "a.zip", directory, survey.result().rules, 40, { bytes: 0, shadowed: 39, longestPath: 3, candidates: () => offsets.slice(1) }, () => {});

  expect(await view.find("f0")).toMatchObject({ path: "f0", size: 0 });
  expect(reads).toBe(9);
});
