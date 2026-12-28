import type { Deps } from "../types";
import type { ArchiveEntryInfo, ArchivePath } from "../archive";
import { toArchivePath } from "../archive";
import type { AssetMetadata, AssetVersion } from "../asset/model";
import { isOriginal } from "../asset/usecase/shared";
import { locateArchiveEntry, type Asked, type Lookup } from "../file/locate";
import { mountedArchive, openMounted, tablesOf, type MountDeps, type MountedArchive } from "./mount-archive";
import { placeOf, type Place } from "./mount-rule";
import type { BindingKey, ClaimToken } from "./repository";
import type { Binding, CompatBucket, CompatError, ObjectKey, Result, StripRule } from "./model";

export type FolderBinding = Extract<Binding, { kind: "folder" }>;

type Bound<B> = { binding: B; asset: AssetMetadata; version: AssetVersion | null };

/** A key that holds an asset's own bytes. `binding.key` differs from `key` for a mounted folder's original. */
export type ResolvedFile = Bound<Binding> & { kind: "file"; key: ObjectKey };

/** A key that names one entry of a mounted archive. It is part of a version, so nothing writes to it. */
export type ResolvedEntry = Bound<FolderBinding> & { kind: "entry"; key: ObjectKey; archive: MountedArchive; entry: ArchiveEntryInfo };

export type Resolved = ResolvedFile | ResolvedEntry;

export type BindingDeps = Pick<Deps, "compat" | "metadata" | "versions">;

export const TABLE_TOO_LARGE = "a mounted archive whose directory is over 100,000 entries or 20 MiB";

export const ENTRY_IS_READ_ONLY: CompatError = {
  code: "conflict", message: "The object is an entry of a mounted archive. Write the archive itself to change it.",
};

const FOLDER_IS_NOT_AN_OBJECT: CompatError = { code: "conflict", message: "The key is a folder mount and cannot hold an object." };

const fail = (error: CompatError): { ok: false; error: CompatError } => ({ ok: false, error });

export async function loadBound<B extends { assetId: string }>(
  deps: BindingDeps, bucket: Pick<CompatBucket, "projectId">, binding: B,
): Promise<Bound<B> | null> {
  const found = await deps.versions.findServed(binding.assetId);
  if (!found || found.asset.id !== binding.assetId || found.asset.projectId !== bucket.projectId) return null;
  const { asset, version } = found;
  if (!version || !isOriginal(version)) return { binding, asset, version };
  // The original upload is known here by its asset ID, in records and ETags, whether or not it is also a version 0.
  // As one, it has metadata of its own (ADR-005).
  return { binding, asset: { ...asset, userMeta: version.userMeta }, version: null };
}

/** What may decide `key`, in one read: its own binding, and its folder's. */
export async function bindingsAt(
  deps: Pick<Deps, "compat">, bucket: Pick<CompatBucket, "name" | "mount">, key: ObjectKey,
): Promise<{ exact: Extract<Binding, { kind: "object" }> | null; inFolder: { binding: FolderBinding; name: string } | null }> {
  const place = placeOf(bucket.mount, key);
  const found = await deps.compat.findBindings(bucket.name, place && place.name !== "" ? [key, place.folder] : [key]);
  const exact = found.find((b) => b.key === key);
  const folder = found.find((b) => b.key === place?.folder);
  return {
    exact: exact?.kind === "object" ? exact : null,
    inFolder: place && place.name !== "" && folder?.kind === "folder" ? { binding: folder, name: place.name } : null,
  };
}

/** Exact key, then folder mount, then null (ADR-019 §2). */
export async function resolveKey(deps: MountDeps, bucket: CompatBucket, key: ObjectKey, use: "entry" | "metadata" = "metadata"): Promise<Result<Resolved | null>> {
  const { exact, inFolder } = await bindingsAt(deps, bucket, key);
  const file = exact && await loadBound(deps, bucket, exact);
  if (file) return { ok: true, value: { kind: "file", key, ...file } };
  if (!inFolder) return { ok: true, value: null };
  const folder = await loadBound(deps, bucket, inFolder.binding);
  if (!folder) return { ok: true, value: null };
  if (inFolder.name === folder.asset.filename) return { ok: true, value: { kind: "file", key, ...folder } };
  return resolveEntry(deps, bucket, folder, key, inFolder.name, use);
}

/**
 * Whether an entry was deleted under its key. A bucket records its deletes
 * while it has an upstream, and only the key's own hides an entry: what else
 * the delete of an archive hides is the upstream's, not a later archive's.
 */
async function isBuried(deps: Pick<Deps, "compat">, bucket: Pick<CompatBucket, "name" | "upstream">, key: ObjectKey): Promise<boolean> {
  return bucket.upstream !== null && deps.compat.tombstones.covers(bucket.name, [{ scope: "object", key }]);
}

async function resolveEntry(
  deps: MountDeps, bucket: CompatBucket, folder: Bound<FolderBinding>, key: ObjectKey, name: string, use: "entry" | "metadata",
): Promise<Result<ResolvedEntry | null>> {
  const archive = bucket.mount && mountedArchive(folder.binding.key, bucket.mount.strip, folder.asset, folder.version);
  const path = toArchivePath(name);
  if (!archive || !path) return { ok: true, value: null };
  const opened = await openMounted(deps, archive, use);
  if (!opened.ok) return opened.reason === "too-large" ? fail({ code: "not_implemented", what: TABLE_TOO_LARGE }) : { ok: true, value: null };
  let entry = await opened.reader.stat(path);
  if (use === "entry" && !entry && archive.source.replaceableUntil && Date.now() < archive.source.replaceableUntil) {
    const current = await openMounted(deps, archive);
    if (current.ok) entry = await current.reader.stat(path);
  }
  if (entry && await isBuried(deps, bucket, key)) return { ok: true, value: null };
  return { ok: true, value: entry && { kind: "entry", key, archive, entry, ...folder } };
}

export function locateEntry(deps: MountDeps, archive: MountedArchive, path: ArchivePath, asked: Asked): Promise<Lookup> {
  return locateArchiveEntry({ storage: deps.storage, archives: tablesOf(deps, archive) }, archive.source, path, asked);
}

/** The entry `key` names in whichever version of a mounted folder's asset a reader was granted. */
export function entryLocator(
  deps: MountDeps, bucket: Pick<CompatBucket, "name" | "upstream">, binding: FolderBinding, strip: StripRule, key: ObjectKey,
): MountedEntry {
  return async (asset, version, asked) => {
    const archive = mountedArchive(binding.key, strip, asset, version);
    const path = toArchivePath(key.slice(binding.key.length));
    if (!archive || !path || await isBuried(deps, bucket, key)) return null;
    const opened = await openMounted(deps, archive, "entry");
    if (!opened.ok) return opened.reason === "too-large" ? { refused: 501, error: `Not implemented: ${TABLE_TOO_LARGE}` } : null;
    return locateEntry(deps, archive, path, asked);
  };
}

export type MountedEntry = (asset: AssetMetadata, version: AssetVersion | null, asked: Asked) => Promise<Lookup>;

/** A hold on the row that will bind a new object: the folder's for an original, the key's own for anything else. */
export type NewKeyClaim =
  | { kind: "claimed"; key: BindingKey; token: ClaimToken }
  | { kind: "busy" }
  /** The key came to name something, or a row of a deleted asset was cleared: resolve it again. */
  | { kind: "retry" }
  | { kind: "refused"; error: CompatError };

/**
 * Claim `key`, which resolved to nothing. The key's own row is claimed first
 * and kept until the folder's is, so of two writers of one key only one can
 * go on to bind it, whichever row it ends up in.
 */
export async function claimNewKey(
  deps: MountDeps, bucket: CompatBucket, key: ObjectKey, hold: { now: number; staleBefore: number },
): Promise<NewKeyClaim> {
  const place = placeOf(bucket.mount, key);
  if (place?.name === "") return { kind: "refused", error: FOLDER_IS_NOT_AN_OBJECT };
  const own = await claimRow(deps, bucket, key, "object", hold);
  if (own.kind !== "claimed" || !place) return own.kind === "taken" ? { kind: "retry" } : own;
  try {
    const claim = await claimIn(deps, bucket, key, place, own.token, hold);
    if (claim.kind !== "claimed" || claim.key !== key) await deps.compat.releaseClaim(bucket.name, key, own.token);
    return claim;
  } catch (e) {
    await deps.compat.releaseClaim(bucket.name, key, own.token);
    throw e;
  }
}

type RowClaim = Exclude<NewKeyClaim, { kind: "refused" }> | { kind: "taken"; binding: Binding };

async function claimRow(
  deps: MountDeps, bucket: CompatBucket, key: BindingKey, kind: Binding["kind"], { now, staleBefore }: { now: number; staleBefore: number },
): Promise<RowClaim> {
  const claim = await deps.compat.claim(bucket.name, key, kind, now, staleBefore);
  if (claim.kind === "claimed") return { kind: "claimed", key, token: claim.token };
  if (claim.kind === "busy") return { kind: "busy" };
  if (await loadBound(deps, bucket, claim.binding)) return { kind: "taken", binding: claim.binding };
  await deps.compat.deleteBinding(bucket.name, key, claim.binding.assetId);
  return { kind: "retry" };
}

async function claimIn(
  deps: MountDeps, bucket: CompatBucket, key: ObjectKey, { folder, name }: Place, token: ClaimToken, hold: { now: number; staleBefore: number },
): Promise<NewKeyClaim> {
  const own: NewKeyClaim = { kind: "claimed", key, token };
  if (!name.includes("/")) {
    const claim = await claimRow(deps, bucket, folder, "folder", hold);
    if (claim.kind !== "taken") return claim;
    if (claim.binding.kind === "object") return own;
  }
  const resolved = await resolveKey(deps, bucket, key);
  if (!resolved.ok) return { kind: "refused", error: resolved.error };
  return resolved.value ? { kind: "retry" } : own;
}
