import { mountedArchive, openMounted, type MountDeps, type MountedArchive } from "./mount-archive";
import { after, at, compareKeys, listPage, type Cursor, type KeyScan, type ListedPage, type ListQuery, type Scanned } from "./list";
import { keyIn, placeOf } from "./mount-rule";
import { loadBound, TABLE_TOO_LARGE, type FolderBinding, type Resolved, type ResolvedFile } from "./mounts";
import type { ArchivePath } from "../archive";
import type { Binding, CompatBucket, MountRule, ObjectKey, Result } from "./model";

/**
 * What one page may open (ADR-019 §2). A page that needs more ends early with
 * a token, so its storage and database reads stay bounded.
 */
export const LIST_ARCHIVE_CAP = 20;
export const LIST_FOLDER_CAP = 200;

const FOLDERS_AT_ONCE = 20;
const DELIMITED_BATCH = 1000;
const BURIED_BATCH = 1000;
/** How many scans of one page may find deleted entries. */
export const LIST_BURIED_CAP = 10;

type ObjectBinding = Extract<Binding, { kind: "object" }>;

export type Listed =
  | { kind: "bound"; key: ObjectKey; binding: ObjectBinding }
  | { kind: "resolved"; key: ObjectKey; object: Resolved };

/** A folder whose keys all fold into one common prefix stands for them, unopened. */
type Row = Listed | { kind: "folded"; key: FolderBinding["key"] };

type Folder = Omit<ResolvedFile, "kind" | "key" | "binding"> & { binding: FolderBinding };

export async function listObjects(deps: MountDeps, bucket: CompatBucket, query: ListQuery): Promise<Result<ListedPage<Listed>>> {
  const batch = query.delimiter ? DELIMITED_BATCH : query.maxResults + 1;
  const scan = bucket.mount ? unburied(deps, bucket, mountedScan(deps, bucket, bucket.mount, query)) : plainScan(deps, bucket);
  const page = await listPage(query, scan, batch);
  return page.ok ? { ok: true, value: { ...page.value, objects: page.value.objects.filter((row) => row.kind !== "folded") } } : page;
}

const boundRow = (binding: ObjectBinding): Listed => ({ kind: "bound", key: binding.key, binding });

function plainScan(deps: MountDeps, bucket: CompatBucket): KeyScan<Listed> {
  return async (from, until, limit) => {
    const bindings = await deps.compat.scanBindings(bucket.name, from, until, limit);
    const rest = bindings.length < limit ? null : after(bindings[bindings.length - 1].key);
    return { ok: true, value: { rows: bindings.flatMap((b) => b.kind === "object" ? [boundRow(b)] : []), rest } };
  };
}

/** `scan` without the entries that were deleted under their keys, which a bucket records while it has an upstream. */
function unburied(deps: MountDeps, bucket: CompatBucket, scan: KeyScan<Row>): KeyScan<Row> {
  if (bucket.upstream === null) return scan;
  let found = 0;
  return async (from, until, limit) => {
    const scanned = await scan(from, until, found > 0 ? Math.max(limit, BURIED_BATCH) : limit);
    if (!scanned.ok) return scanned;
    const { rows, rest } = scanned.value;
    const entries = rows.flatMap((row) => row.kind === "resolved" && row.object.kind === "entry" ? [row.key] : []);
    const buried = entries.length > 0 ? await deps.compat.tombstones.buried(bucket.name, entries) : new Set<string>();
    if (buried.size === 0) return scanned;
    found++;
    const left = rows.filter((row) => row.kind !== "resolved" || row.object.kind !== "entry" || !buried.has(row.key));
    return { ok: true, value: rest && found >= LIST_BURIED_CAP ? { rows: left, rest, paused: true } : { ...scanned.value, rows: left } };
  };
}

/** The bucket's bindings, with each mounted folder's original and entries put in among them in key order. */
function mountedScan(deps: MountDeps, bucket: CompatBucket, rule: MountRule, { prefix, delimiter }: ListQuery): KeyScan<Row> {
  let foldersLoaded = 0;
  const opened = new Set<string>();

  const isWithin = (key: string | null, folder: string) => key !== null && key !== folder && key.startsWith(folder);
  const folds = (folder: string, from: string, until: string | null) =>
    delimiter !== null && folder.length > prefix.length && folder.startsWith(prefix) && !isWithin(from, folder) && !isWithin(until, folder);

  async function enclosing(from: string): Promise<Binding[]> {
    const place = placeOf(rule, from);
    if (!place || place.name === "") return [];
    return (await deps.compat.findBindings(bucket.name, [place.folder])).filter((b) => b.kind === "folder");
  }

  return async (from, until, limit) => {
    const scanned = await deps.compat.scanBindings(bucket.name, from, until, limit);
    let bindings = [...await enclosing(from), ...scanned];
    let rest: Cursor | null = null;
    if (scanned.length === limit) {
      const last = bindings[bindings.length - 1];
      const open = last.kind === "folder" && !folds(last.key, from, until);
      // Nothing is known yet of the keys bound inside a last folder.
      if (open) bindings = bindings.slice(0, -1);
      rest = open ? at(last.key) : after(last.key);
    }
    const horizon = rest?.skip ?? null;
    const isScanned = (key: string) =>
      (until === null || compareKeys(key, until) < 0) && (horizon === null || compareKeys(key, horizon) <= 0);

    const toOpen = bindings.filter((b): b is FolderBinding => b.kind === "folder" && !folds(b.key, from, until));
    const loaded = new Map<string, Folder | null>();
    const load = async (folder: FolderBinding) => {
      if (!loaded.has(folder.key)) {
        const start = toOpen.indexOf(folder);
        const group = toOpen.slice(start, start + Math.min(FOLDERS_AT_ONCE, LIST_FOLDER_CAP - foldersLoaded));
        foldersLoaded += group.length;
        const found = await Promise.all(group.map((b) => loadBound(deps, bucket, b)));
        group.forEach((b, i) => loaded.set(b.key, found[i]));
      }
      return loaded.get(folder.key) ?? null;
    };

    const rows: Row[] = [];
    const paused = (key: string): Result<Scanned<Row>> => ({ ok: true, value: { rows, rest: at(key), paused: true } });
    for (let i = 0; i < bindings.length;) {
      const binding = bindings[i++];
      if (binding.kind === "object") {
        rows.push(boundRow(binding));
      } else if (folds(binding.key, from, until)) {
        rows.push({ kind: "folded", key: binding.key });
      } else if (!binding.key.startsWith(prefix) && !prefix.startsWith(binding.key)) {
        return { ok: true, value: { rows, rest: null } };
      } else {
        const exact: Listed[] = [];
        for (let b = bindings[i]; b?.kind === "object" && b.key.startsWith(binding.key); b = bindings[++i]) exact.push(boundRow(b));
        const resumeAt = isWithin(from, binding.key) ? from : binding.key;
        if (!loaded.has(binding.key) && foldersLoaded >= LIST_FOLDER_CAP) return paused(resumeAt);
        const folder = await load(binding);
        const archive = folder && mountedArchive(binding.key, rule.strip, folder.asset, folder.version);
        if (archive && !opened.has(binding.key) && opened.size >= LIST_ARCHIVE_CAP) return paused(resumeAt);
        if (archive) opened.add(binding.key);
        const own = folder ? await keysOf(deps, folder, archive, from, limit) : { ok: true as const, value: [] };
        if (!own.ok) return own;
        rows.push(...merged(exact, own.value.filter(({ key }) => isScanned(key))));
      }
      if (rows.length >= limit) {
        rows.length = limit;
        return { ok: true, value: { rows, rest: after(rows[limit - 1].key) } };
      }
    }
    return { ok: true, value: { rows, rest } };
  };
}

function merged(exact: Listed[], own: Listed[]): Listed[] {
  if (exact.length === 0) return own;
  const byKey = new Map([...own, ...exact].map((row) => [row.key, row]));
  return [...byKey.values()].sort((a, b) => compareKeys(a.key, b.key));
}

/** The first `limit` keys from `from` that a mounted folder's asset holds: its original, and its entries. */
async function keysOf(
  deps: MountDeps, folder: Folder, archive: MountedArchive | null, from: string, limit: number,
): Promise<Result<Listed[]>> {
  const { key: root } = folder.binding;
  const originalKey = keyIn(root, folder.asset.filename);
  const original: Listed[] = compareKeys(originalKey, from) >= 0
    ? [{ kind: "resolved", key: originalKey, object: { kind: "file", key: originalKey, ...folder } }]
    : [];
  if (!archive) return { ok: true, value: original };
  const opened = await openMounted(deps, archive);
  if (!opened.ok) {
    return opened.reason === "too-large" ? { ok: false, error: { code: "not_implemented", what: TABLE_TOO_LARGE } } : { ok: true, value: original };
  }
  const start = from.startsWith(root) ? from.slice(root.length) : "";
  const first = await opened.reader.stat(start as ArchivePath);
  const { entries } = await opened.reader.list({ after: start, limit });
  const inFolder = [...(first ? [first] : []), ...entries].map((entry): Listed => {
    const key = keyIn(root, entry.path);
    return { kind: "resolved", key, object: { kind: "entry", key, archive, entry, ...folder } };
  });
  return { ok: true, value: merged(original, inFolder) };
}
