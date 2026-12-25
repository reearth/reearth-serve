import { describe, expect, test } from "vitest";
import { needsArchiveIndex, NO_ARCHIVE_SETTINGS, parseArchiveSettings, servedOnArrival } from "./archive-settings";
import { detectArchiveFormat } from "./model";

describe("archive settings", () => {
  test("are all off unless set to exactly true", () => {
    expect(parseArchiveSettings({})).toEqual(NO_ARCHIVE_SETTINGS);
    expect(parseArchiveSettings({ SERVE_ALL_ARCHIVES_ON_ARRIVAL: "1", SERVE_MISSED_ENTRIES_FROM_ORIGINAL: "yes", ACCEPT_MORE_ARCHIVE_FORMATS: "TRUE" }))
      .toEqual(NO_ARCHIVE_SETTINGS);
  });

  test("turn on one by one", () => {
    expect(parseArchiveSettings({ SERVE_ALL_ARCHIVES_ON_ARRIVAL: "true" })).toEqual({ ...NO_ARCHIVE_SETTINGS, allOnArrival: true });
    expect(parseArchiveSettings({ SERVE_MISSED_ENTRIES_FROM_ORIGINAL: "true" })).toEqual({ ...NO_ARCHIVE_SETTINGS, missedFromOriginal: true });
    expect(parseArchiveSettings({ ACCEPT_MORE_ARCHIVE_FORMATS: "true" })).toEqual({ ...NO_ARCHIVE_SETTINGS, moreFormats: true });
  });

  test("a zip is served on arrival either way, a tar only when asked for", () => {
    expect(servedOnArrival("zip", NO_ARCHIVE_SETTINGS)).toBe(true);
    expect(servedOnArrival("tar.gz", NO_ARCHIVE_SETTINGS)).toBe(false);
    expect(servedOnArrival("tar.gz", { ...NO_ARCHIVE_SETTINGS, allOnArrival: true })).toBe(true);
    expect(servedOnArrival(undefined, { ...NO_ARCHIVE_SETTINGS, allOnArrival: true })).toBe(false);
  });

  test("either way of reading in place asks for an index", () => {
    expect(needsArchiveIndex(NO_ARCHIVE_SETTINGS)).toBe(false);
    expect(needsArchiveIndex({ ...NO_ARCHIVE_SETTINGS, moreFormats: true })).toBe(false);
    expect(needsArchiveIndex({ ...NO_ARCHIVE_SETTINGS, allOnArrival: true })).toBe(true);
    expect(needsArchiveIndex({ ...NO_ARCHIVE_SETTINGS, missedFromOriginal: true })).toBe(true);
  });
});

test.each([
  ["a.7z", "7z"], ["a.tar.xz", "tar.xz"], ["a.TXZ", "tar.xz"], ["a.tar.zst", "tar.zst"], ["a.tzst", "tar.zst"],
] as const)("%s is a single file until more formats are accepted", (name, format) => {
  expect(detectArchiveFormat(name, NO_ARCHIVE_SETTINGS)).toBeNull();
  expect(detectArchiveFormat(name, { moreFormats: true })).toBe(format);
});

test("the formats accepted before are archives either way", () => {
  for (const moreFormats of [false, true]) {
    for (const [name, format] of [["a.zip", "zip"], ["a.tar", "tar"], ["a.tgz", "tar.gz"], ["a.tar.gz", "tar.gz"], ["a.tar.bz2", "tar.bz2"], ["a.gz", null]] as const) {
      expect(detectArchiveFormat(name, { moreFormats })).toBe(format);
    }
  }
});
