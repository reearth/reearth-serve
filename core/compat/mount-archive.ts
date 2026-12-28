import { openArchive, readAll, type ArchiveCache, type ArchiveSource, type Built, type OpenResult } from "../archive";
import { assetLayouts } from "../asset/layout";
import type { AssetMetadata, AssetVersion } from "../asset/model";
import type { Deps } from "../types";
import { splitObjectName } from "./entry-names";
import { buildEntryTable, MAX_STORED_BYTES, type NamingRule } from "./entry-table";
import { readTable, type TableIdentity } from "./entry-table-format";
import type { FolderKey, StripRule } from "./model";

export type MountDeps = Pick<Deps, "compat" | "metadata" | "versions" | "storage" | "archives">;

/** One version of a mounted archive whose entries are read in place. */
export type MountedArchive = {
  source: ArchiveSource;
  rule: NamingRule;
  tableKey: string;
  assetId: string;
  versionId: string | null;
};

const SLICE_BYTES = 64 * 1024;

export function entryTableKey(root: string): string {
  return `${root}/_archive/mount.v1`;
}

/** Null when the object holds no entries Serve reads yet: only `.zip`, in that case, does. */
export function mountedArchive(folder: FolderKey, strip: StripRule, asset: AssetMetadata, version: AssetVersion | null): MountedArchive | null {
  if (splitObjectName(asset.filename).extension !== ".zip") return null;
  const [layout] = assetLayouts(asset, version);
  return {
    source: { key: layout.originalKey, size: layout.size, filename: layout.filename, replaceableUntil: layout.replaceableUntil, ...(layout.etag && { etag: layout.etag }) },
    rule: { folder, objectName: asset.filename, strip },
    tableKey: entryTableKey(layout.root),
    assetId: asset.id,
    versionId: version?.id ?? null,
  };
}

/** The archive as ADR-018's reader opens it, with its names taken from the entry table. */
export function openMounted(deps: MountDeps, archive: MountedArchive, use: "metadata" | "entry" = "metadata"): Promise<OpenResult> {
  return openArchive({ storage: deps.storage, archives: tablesOf(deps, archive) }, archive.source, use);
}

export function tablesOf(deps: MountDeps, archive: MountedArchive): ArchiveCache {
  const key = (source: string) => `mount:${source}#${JSON.stringify(archive.rule)}`;
  return {
    // Requests share the build, so it must not read through a storage that gives up when one client leaves.
    load: source => deps.archives.load(key(source), () => loadTable({ ...deps, storage: deps.archives.storage ?? deps.storage }, archive)),
    evict: source => deps.archives.evict(key(source)),
    distrust: () => {},
    distrusted: () => false,
  };
}

async function loadTable(deps: MountDeps, archive: MountedArchive): Promise<Built> {
  const { storage } = deps;
  const original = await storage.head(archive.source.key);
  if (!original) return { ok: false, reason: "missing" };
  const identity: TableIdentity = { ...archive.rule, size: original.size, etag: original.etag ?? null };
  const stored = identity.etag === null ? null : await storedTable(deps, archive, identity);
  if (stored) return stored;

  const built = await buildEntryTable(storage, archive.source.key, original.size, archive.rule);
  if (!built.ok) return built;
  const view = readTable(built.bytes, identity);
  if (!view) return { ok: false, reason: "missing" };
  if (identity.etag !== null) await store(deps, archive, built.bytes);
  return { ok: true, view, bytes: built.bytes.byteLength };
}

async function storedTable({ storage }: MountDeps, { tableKey }: MountedArchive, identity: TableIdentity): Promise<Built | null> {
  try {
    const file = await storage.get(tableKey);
    if (!file) return null;
    if (file.size > MAX_STORED_BYTES) {
      await file.body.cancel();
      return null;
    }
    const bytes = await readAll(file.body, file.size);
    const view = readTable(bytes, identity);
    if (!view) console.warn(`compat: entry table ${tableKey} is not usable and is built again`);
    return view && { ok: true, view, bytes: bytes.byteLength };
  } catch (e) {
    console.warn(`compat: entry table ${tableKey} is unreadable:`, e);
    return null;
  }
}

/**
 * The table only saves work, so failing to store it fails nothing. Rows go
 * before objects when a version is deleted, so a table stored after its row
 * went is one the deletion may have missed.
 */
async function store(deps: MountDeps, archive: MountedArchive, bytes: Uint8Array): Promise<void> {
  try {
    await deps.storage.put(archive.tableKey, inSlices(bytes), "application/octet-stream", bytes.byteLength);
    const asset = archive.versionId ? null : await deps.metadata.find(archive.assetId);
    const exists = archive.versionId ? await deps.versions.find(archive.versionId) !== null : asset !== null && !asset.originalDeleted;
    if (!exists) await deps.storage.delete(archive.tableKey);
  } catch (e) {
    console.warn(`compat: entry table ${archive.tableKey} was not stored:`, e);
  }
}

/** Copies, since a runtime may take over the buffers it is handed and the reader keeps these. */
function inSlices(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(at, (at += SLICE_BYTES)));
    },
  });
}
