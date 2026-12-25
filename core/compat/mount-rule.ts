import type { FolderKey, MountRule, ObjectKey } from "./model";

/** Where a key lies in a mounting bucket: its folder and the rest of the key, empty for the folder's own key. */
export type Place = { folder: FolderKey; name: string };

export function placeOf(rule: MountRule | null, key: string): Place | null {
  if (!rule || !key.startsWith(rule.prefix)) return null;
  let end = rule.prefix.length;
  for (let i = 0; i < rule.depth; i++) {
    const slash = key.indexOf("/", end);
    if (slash <= end) return null;
    end = slash + 1;
  }
  return { folder: key.slice(0, end) as FolderKey, name: key.slice(end) };
}

export function keyIn(folder: FolderKey, name: string): ObjectKey {
  return `${folder}${name}` as ObjectKey;
}
