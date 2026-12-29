import nodePath from "node:path";
import type { FileEntry } from "../shared/api";

/** Throws unless every entry has a name inside `dest`. It does not look at links on disk. */
export function requireNamesInside(
  dest: string,
  entries: readonly Pick<FileEntry, "path">[],
  localName: (path: string) => string = path => path,
  path: typeof nodePath = nodePath,
): void {
  // As for the names below: join() puts "C:" at the root of the drive, resolve() at its current folder.
  const folder = path.resolve(path.join(dest, "."));
  const inside = path.join(folder, path.sep);
  for (const entry of entries) {
    const name = localName(entry.path);
    const local = path.join(dest, name);
    const target = path.resolve(local);
    // parse().root also finds a Windows drive without a slash, which isAbsolute() does not.
    if (path.parse(name).root || local.endsWith(path.sep) || target === folder || !target.startsWith(inside)) {
      throw new Error(`The file list names ${JSON.stringify(entry.path)}, which is not a file inside the destination folder. Nothing was changed.`);
    }
  }
}
