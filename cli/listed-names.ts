import nodePath from "node:path";
import type { FileEntry } from "../shared/api";

/** Throws unless every entry has a name inside `dest`. It does not look at links on disk. */
export function requireNamesInside(
  dest: string,
  entries: readonly Pick<FileEntry, "path">[],
  localName: (path: string) => string = path => path,
  path: typeof nodePath = nodePath,
): void {
  const folder = path.resolve(dest);
  const inside = path.join(folder, path.sep);
  for (const entry of entries) {
    const name = localName(entry.path);
    const target = path.resolve(path.join(dest, name));
    // parse().root also finds a Windows drive without a slash, which isAbsolute() does not.
    if (path.parse(name).root || target === folder || !target.startsWith(inside)) {
      throw new Error(`The file list names ${JSON.stringify(entry.path)}, which is not a file inside the destination folder. Nothing was changed.`);
    }
  }
}
