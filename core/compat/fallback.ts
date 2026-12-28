import type { Deps } from "../types";
import { accessModeOf } from "../access/resolve";
import type { AssetMetadata } from "../asset/model";
import { ifRangeHolds } from "../file/caching";
import type { Asked, Lookup, Refused } from "../file/locate";
import { readStoredType, storedMediaType } from "../file/media-type";
import type { StoredFile } from "../asset/model";
import { resolveRange } from "../file/stream";
import { ARCHIVE_EXTENSIONS } from "./entry-names";
import { createHasher, hexOf } from "./hash";
import { bindingsAt, loadBound, type BindingDeps } from "./mounts";
import { keyIn, placeOf } from "./mount-rule";
import type { Binding, CompatBucket, CompatError, ObjectAccess, ObjectInfo, ObjectKey, Result } from "./model";
import { archiveContentOf, hiding, topOf } from "./tombstones";
import { exactHashesOf, type Upstream, type UpstreamObject } from "./upstream";

export type FallbackDeps = BindingDeps & Pick<Deps, "compatUpstreams">;

/** A key that names nothing in Serve, answered from the bucket's upstream. */
export type UpstreamHit = {
  info: ObjectInfo;
  public: boolean;
  /** Whether its import may still make it an object of Serve's own. */
  arriving(): Promise<boolean>;
  locate(asked: Asked): Promise<Lookup>;
};

type Admitted = {
  /** The imported archives whose content the key lies in. Their access is the key's. */
  archives: AssetMetadata[];
};

const UNAVAILABLE: { ok: false; error: CompatError } = { ok: false, error: { code: "upstream_unavailable" } };
const UNREADABLE: Refused = { refused: 502, error: "The object's store did not answer" };

/**
 * The bucket's upstream, "off" when it has none or the operator set none up,
 * or "missing" when the bucket names a profile the operator no longer has.
 */
export function upstreamOf(deps: Pick<Deps, "compatUpstreams">, bucket: CompatBucket): Upstream | "off" | "missing" {
  if (!deps.compatUpstreams || bucket.upstream === null) return "off";
  const upstream = deps.compatUpstreams.find(bucket.upstream, bucket.projectId);
  if (upstream) return upstream;
  console.error(`compat: bucket ${bucket.name} names the upstream profile ${bucket.upstream}, which COMPAT_UPSTREAMS does not give its project`);
  return "missing";
}

/**
 * Whether the upstream may answer for `key`, which names nothing in Serve.
 * Not once the key or its archive was deleted, and not for an original Serve
 * holds but may not show to this reader. The content of an archive that
 * Serve holds comes from that archive, except while it is the very copy that
 * was imported: the upstream may hold extracted files Serve cannot read out
 * of it, such as those of a 7z.
 */
async function admit(deps: FallbackDeps, bucket: CompatBucket, key: ObjectKey): Promise<Admitted | null> {
  const [hidden, archives] = await Promise.all([
    deps.compat.tombstones.covers(bucket.name, hiding(bucket.mount, key)),
    archivesOver(deps, bucket, key),
  ]);
  return hidden || typeof archives === "string" ? null : { archives };
}

/**
 * The imported archives whose content `key` lies in, "archive" when one that
 * Serve holds decides it alone, or "held" when the key itself is bound or a
 * binding that matters has lost its asset.
 */
async function archivesOver(deps: FallbackDeps, bucket: CompatBucket, key: ObjectKey): Promise<AssetMetadata[] | "archive" | "held"> {
  const [{ exact, inFolder }, beside] = await Promise.all([bindingsAt(deps, bucket, key), archivesBeside(deps, bucket, key)]);
  if (exact) return "held";
  const owners: Owner[] = beside.map((binding) => ({ original: binding.key as ObjectKey, assetId: binding.assetId }));
  if (inFolder) {
    const folder = await loadBound(deps, bucket, inFolder.binding);
    if (!folder || inFolder.name === folder.asset.filename) return "held";
    if (archiveContentOf(folder.asset.filename) === `${topOf(inFolder.name)}/`) {
      owners.push({ original: keyIn(inFolder.binding.key, folder.asset.filename), assetId: folder.asset.id });
    }
  }
  const archives = await Promise.all(owners.map((owner) => importedArchive(deps, bucket, owner)));
  if (archives.includes("held")) return "held";
  return archives.includes("archive") ? "archive" : archives.filter((archive) => typeof archive !== "string");
}

/**
 * The access a copy of the upstream's `key` gets, or why it must not be
 * copied (see `archivesOver`). The content of an imported archive is never
 * more open than the archive.
 */
export async function importAccess(deps: FallbackDeps, bucket: CompatBucket, key: ObjectKey): Promise<ObjectAccess | "archive" | "held"> {
  const archives = await archivesOver(deps, bucket, key);
  if (typeof archives === "string") return archives;
  return archives.every(isPublic) ? bucket.defaultObjectAccess : "restricted";
}

const isPublic = (asset: AssetMetadata) => accessModeOf(asset) === "public";

type Owner = { original: ObjectKey; assetId: string };

/** The keys bound to an archive whose content `key` would be, whichever file was the first in their folder. */
async function archivesBeside(deps: FallbackDeps, bucket: CompatBucket, key: ObjectKey): Promise<Binding[]> {
  const place = placeOf(bucket.mount, key);
  if (!place || topOf(place.name) === "") return [];
  return deps.compat.findBindings(bucket.name, ARCHIVE_EXTENSIONS.map((ext) => keyIn(place.folder, topOf(place.name) + ext)));
}

/** The asset an owner names if it is still the copy that was imported, "archive" if it is not, or "held" if it is gone. */
async function importedArchive(deps: FallbackDeps, bucket: CompatBucket, { original, assetId }: Owner): Promise<AssetMetadata | "archive" | "held"> {
  const bound = await loadBound(deps, bucket, { assetId });
  if (!bound) return "held";
  return bound.version === null && await deps.compat.imports.importedAs(bucket.name, original, assetId) ? bound.asset : "archive";
}

/** An original, as opposed to a file extracted from an archive: importing the archive brings those along. */
function importsByItself(bucket: CompatBucket, key: ObjectKey): boolean {
  const place = placeOf(bucket.mount, key);
  return place === null || (place.name !== "" && !place.name.includes("/"));
}

/** Ask the upstream for a key that names nothing in Serve, and queue its import unless a delete is checking it (null time). */
export async function askUpstream(deps: FallbackDeps, bucket: CompatBucket, key: ObjectKey, now: number | null): Promise<Result<UpstreamHit | null>> {
  const upstream = upstreamOf(deps, bucket);
  if (upstream === "off") return { ok: true, value: null };
  const admitted = await admit(deps, bucket, key);
  if (!admitted) return { ok: true, value: null };
  return upstream === "missing" ? UNAVAILABLE : headed(deps, upstream, bucket, key, admitted, now);
}

/**
 * The same for a reader nobody vouches for, on the objects host. Every miss in
 * the bucket asks the upstream, whether or not its answer may be shown, so
 * neither time nor an outage tells a private or deleted key from a missing one.
 */
export async function askUpstreamPublicly(deps: FallbackDeps, bucket: CompatBucket, key: ObjectKey, now: number): Promise<Result<UpstreamHit | null>> {
  if (bucket.defaultObjectAccess !== "public") return { ok: true, value: null };
  const upstream = upstreamOf(deps, bucket);
  if (upstream === "off") return { ok: true, value: null };
  if (upstream === "missing") return UNAVAILABLE;
  const admitted = await admit(deps, bucket, key);
  if (admitted) {
    const hit = await headed(deps, upstream, bucket, key, admitted, now);
    return hit.ok && hit.value && !hit.value.public ? { ok: true, value: null } : hit;
  }
  const headOnly = await upstream.head(key);
  return headOnly.ok ? { ok: true, value: null } : UNAVAILABLE;
}

async function headed(
  deps: FallbackDeps, upstream: Upstream, bucket: CompatBucket, key: ObjectKey, { archives }: Admitted, now: number | null,
): Promise<Result<UpstreamHit | null>> {
  const head = await upstream.head(key);
  if (!head.ok) {
    logFailure(upstream, "head", head);
    return UNAVAILABLE;
  }
  if (!head.value) return { ok: true, value: null };
  const imported = now !== null && archives.length === 0 && importsByItself(bucket, key);
  if (imported) {
    await deps.compat.imports.enqueue(bucket.name, [key], now, false).catch((e) => console.error(`compat: an import in ${bucket.name} was not queued:`, e));
  }
  const arriving = async () => {
    const state = imported ? await deps.compat.imports.stateOf(bucket.name, key) : "failed";
    return state !== "failed" && state !== "skipped";
  };
  return { ok: true, value: { ...hitOf(upstream, bucket, key, head.value, archives), arriving } };
}

function hitOf(upstream: Upstream, bucket: CompatBucket, key: ObjectKey, object: UpstreamObject, archives: AssetMetadata[]): Omit<UpstreamHit, "arriving"> {
  return {
    info: infoOf(bucket, key, object),
    public: archives.length > 0 ? archives.every(isPublic) : bucket.defaultObjectAccess === "public",
    async locate({ range, ifRange }) {
      // An object stored as gzip is only ever sent whole or decoded from its start.
      const wanted = object.contentEncoding !== "gzip" && ifRangeHolds(ifRange, quotedEtagOf(object)) ? resolveRange(range, object.size) : null;
      const part = wanted?.kind === "part" ? { offset: wanted.offset, length: wanted.length } : null;
      const file = await fileOf(upstream, key, object, part);
      if (!file) return UNREADABLE;
      return {
        from: "upstream",
        file,
        mediaType: readStoredType(object.contentType),
        ...(object.contentEncoding !== null && { contentEncoding: object.contentEncoding }),
        displayName: key.split("/").filter(Boolean).pop() ?? "object",
        originalSize: "unknown",
        rangeRead: async (span) => {
          const reread = await fileOf(upstream, key, object, span);
          if (!reread) throw new Error(`upstream ${upstream.name} did not send a range`);
          return reread;
        },
      };
    },
  };
}

async function fileOf(upstream: Upstream, key: ObjectKey, object: UpstreamObject, part: { offset: number; length: number } | null): Promise<StoredFile | null> {
  const read = await upstream.read(key, object, part);
  if (!read.ok) {
    logFailure(upstream, "read", read);
    return null;
  }
  return {
    body: read.value, size: object.size, contentType: object.contentType, etag: quotedEtagOf(object),
    ...(object.contentEncoding !== null && { contentEncoding: object.contentEncoding }),
    ...(part && { range: { ...part, totalSize: object.size } }),
  };
}

const quotedEtagOf = (object: UpstreamObject) => `"${identityOf(object).etag}"`;

function logFailure(upstream: Upstream, action: string, { reason, status }: { reason: string; status?: number }): void {
  console.error(`compat: upstream ${upstream.name}: ${action} failed: ${reason}${status === undefined ? "" : ` (${status})`}`);
}

/**
 * The upstream's object under Serve's own identifiers, the same on every read
 * until its bytes change. The generation is its time in microseconds, as a
 * GCS generation is, with the ETag deciding below the second an HTTP date has.
 */
export function identityOf({ etag, modified, size }: Pick<UpstreamObject, "etag" | "modified" | "size">): { etag: string; generation: number } {
  const hasher = createHasher();
  hasher.update(new TextEncoder().encode(`${etag}\n${modified.getTime()}\n${size}`));
  const digest = hasher.digest().md5;
  const within = new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0) % 1_000_000;
  return { etag: `u${hexOf(digest)}`, generation: Math.floor(modified.getTime() / 1000) * 1_000_000 + Math.max(within, 1) };
}

function infoOf(bucket: CompatBucket, key: ObjectKey, object: UpstreamObject): ObjectInfo {
  return {
    bucket: bucket.name, key, size: object.size, contentType: storedMediaType(object.contentType), contentEncoding: object.contentEncoding,
    ...identityOf(object), metageneration: 1, created: object.modified, updated: object.modified,
    hashes: exactHashesOf(object), userMeta: object.userMeta,
  };
}
