import { isArchive, splitObjectName } from "./entry-names";
import type { Tombstone } from "./import-store";
import { placeOf } from "./mount-rule";
import type { MountRule, ObjectKey } from "./model";

/** The first segment of a name in a folder: an archive's name without its extension, for all that was extracted from it. */
export const topOf = (name: string) => name.split("/", 1)[0];

/** The folder, beside an archive, that holds what was extracted from it. Null for any other file. */
export function archiveContentOf(filename: string): string | null {
  const { archiveName } = splitObjectName(filename);
  return isArchive(filename) && archiveName !== "" ? `${archiveName}/` : null;
}

/**
 * What deleting `key` hides: the key, and for a mounted archive the content
 * the upstream may hold beside it.
 */
export function buried(mount: MountRule | null, key: ObjectKey): Tombstone[] {
  const place = placeOf(mount, key);
  const content = place && place.name !== "" && !place.name.includes("/") ? archiveContentOf(place.name) : null;
  return [{ scope: "object", key }, ...(place && content !== null ? [{ scope: "folder" as const, key: `${place.folder}${content}` }] : [])];
}

/**
 * The tombstones any of which hides `key`. In a mounted folder a file with an
 * archive's name and no extension is that archive's content too: it is all
 * there is when the archive held one file of its own name.
 */
export function hiding(mount: MountRule | null, key: ObjectKey): Tombstone[] {
  const place = placeOf(mount, key);
  const top = place ? topOf(place.name) : "";
  return [{ scope: "object", key }, ...(place && top !== "" ? [{ scope: "folder" as const, key: `${place.folder}${top}/` }] : [])];
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const mount: MountRule = { prefix: "assets/", depth: 2, strip: "skip-top" };
  const k = (key: string) => key as ObjectKey;
  const hides = (deleted: string, read: string) =>
    hiding(mount, k(read)).some((h) => buried(mount, k(deleted)).some((b) => b.key === h.key && b.scope === h.scope));

  test.each([
    ["assets/aa/bb/city.zip", "assets/aa/bb/city.zip", true],
    ["assets/aa/bb/city.zip", "assets/aa/bb/city/a/b.json", true],
    ["assets/aa/bb/city.7z", "assets/aa/bb/city/a.json", true],
    ["assets/aa/bb/report.pdf.zip", "assets/aa/bb/report.pdf", true],
    ["assets/aa/bb/city.zip", "assets/aa/bb/town/a.json", false],
    ["assets/aa/bb/city.zip", "assets/aa/bb/city.png", false],
    ["assets/aa/bb/city.zip", "assets/aa/cc/city/a.json", false],
    ["assets/aa/bb/city.ZIP", "assets/aa/bb/city/a.json", false],
    ["assets/aa/bb/photo.jpg", "assets/aa/bb/photo/a.json", false],
    ["assets/aa/bb/city/", "assets/aa/bb/city/a.json", false],
    ["other/city.zip", "other/city/a.json", false],
    ["other/report.pdf.zip", "other/report.pdf", false],
    ["assets/aa/bb/deep/report.pdf.zip", "assets/aa/bb/deep/report.pdf", false],
  ])("deleting %s hides %s: %s", (deleted, read, hidden) => {
    expect(hides(deleted, read)).toBe(hidden);
  });
}
