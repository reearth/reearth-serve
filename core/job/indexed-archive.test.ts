import { describe, expect, test } from "vitest";
import { acceptedContainer } from "./indexed-archive";

const ROOT = "assets/a/v/v1";
const index = `${ROOT}/_archive/container.v2`;
const pack = `${ROOT}/_archive/pack.v1`;
const tar = { index, format: "tar.gz", entryCount: 3, rootPrefix: "site/" };
const packed = { index, format: "pack", pack, entryCount: 3, rootPrefix: "" };

describe("acceptedContainer", () => {
  test("takes an index of the archive as it is, and a pack of any format but zip", () => {
    expect(acceptedContainer(ROOT, "tar.gz", tar)).toEqual(tar);
    for (const format of ["tar", "tar.gz", "tar.bz2", "tar.xz", "tar.zst", "7z"] as const) {
      expect(acceptedContainer(ROOT, format, packed), format).toEqual(packed);
    }
  });

  test.each([
    ["another asset's index", "tar.gz", { ...tar, index: "assets/b/v/v1/_archive/container.v2" }],
    ["the asset's index for a version", "tar.gz", { ...tar, index: "assets/a/_archive/container.v2" }],
    ["another asset's pack", "7z", { ...packed, pack: "assets/b/v/v1/_archive/pack.v1" }],
    ["a pack format without a pack", "7z", { ...packed, pack: undefined }],
    ["a pack beside an index of the original", "tar.gz", { ...tar, pack }],
    ["the original's format for one that needs a pack", "7z", tar],
    ["the other tar format", "tar", tar],
    ["a zip", "zip", packed],
    ["a row without a format", undefined, packed],
    ["a missing count", "tar.gz", { ...tar, entryCount: undefined }],
    ["a negative count", "tar.gz", { ...tar, entryCount: -1 }],
    ["an unknown format", "tar.gz", { ...tar, format: "zip" }],
    ["text", "tar.gz", "container"],
    ["null", "tar.gz", null],
  ] as const)("refuses %s", (_, format, reported) => {
    expect(acceptedContainer(ROOT, format, reported)).toBeNull();
  });
});
