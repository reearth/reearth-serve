import type { Deps } from "../types";
import type { AssetMetadata, AssetVersion } from "../asset/model";
import { HoldLost, NotCurrent, ProjectGone, type AtomicWrites, type Publishing } from "../asset/repository";
import type { Project } from "../project/model";
import { authorizeService } from "../auth/access";
import type { ProjectAction } from "../auth/permissions";
import type { ServicePrincipal } from "../auth/types";
import { NotGzipError } from "../asset/compression";
import { uploadAsset } from "../asset/usecase/upload";
import { uploadVersion, type UploadVersionResult } from "../asset/usecase/upload-version";
import { deleteAsset } from "../asset/usecase/delete";
import { setAssetAccess } from "../asset/usecase/set-access";
import { accessModeOf } from "../access/resolve";
import { decideGrant, type GrantRequest } from "./acl";
import { siteHostDepsFrom } from "../site/handler";
import { hashingStream, type HashingStream } from "./hash";
import type { ListQuery } from "./list";
import { listObjects, type Listed } from "./mount-list";
import {
  bindingsAt, claimNewKey, ENTRY_IS_READ_ONLY, entryLocator, loadBound, locateEntry, resolveKey,
  type BindingDeps, type MountedEntry, type NewKeyClaim, type Resolved, type ResolvedFile,
} from "./mounts";
import { generateId } from "../asset/usecase/shared";
import { assetLayouts } from "../asset/layout";
import { locateMain, type Asked, type Lookup } from "../file/locate";
import { storedMediaType } from "../file/media-type";
import { askUpstream, askUpstreamPublicly, type UpstreamHit } from "./fallback";
import type { ImportAttempt, ImportCheck } from "./import-store";
import { owedNotice } from "./notice";
import { buried, hiding } from "./tombstones";
import { newLeaseToken, type BindingKey, type CompatPublish, type LeaseToken, type RecordRef, type VersionRecord } from "./repository";
import {
  parseBucketName,
  type BucketName, type CommitIds, type CompatBucket, type CompatError, type CredentialId, type ExactHashes, type MetadataEdit, type ObjectInfo, type ObjectKey,
  type PutMeta, type Result, type SizedBody,
} from "./model";

export type ObjectLayerDeps = Pick<
  Deps,
  | "compat" | "projects" | "serviceAuthorizer" | "metadata" | "versions" | "writes" | "storage" | "ttlSeconds"
  | "baseUrl" | "extractionQueue" | "thumbnailQueue" | "pendingCleanup" | "siteHosts" | "cache" | "siteHostSuffix"
  | "dns" | "customHostnames" | "siteFallbackOrigin" | "archives" | "archiveSettings" | "blobRefs" | "recordAs" | "compatUpstreams" | "compatNotice" | "limits" | "storageUsage"
>;

export type ListPage = { objects: ObjectInfo[]; prefixes: string[]; nextPageToken: string | null };

export type UploadCommit = CommitIds & {
  hashes: ExactHashes;
  overwritingAssetId: string | null;
  ownedSince: number;
  overwrite(assetId: string): Promise<boolean>;
  heartbeat(): Promise<boolean>;
  hold(): CompatPublish["upload"];
  leftovers(): string[];
};

declare const openedByTheLayer: unique symbol;

export type ObjectGrant = { info: ObjectInfo; public: boolean };

export type OpenObject = {
  readonly info: ObjectInfo;
  /** The bytes to send. Null when storage holds none. */
  locate(asked: Asked): Promise<Lookup>;
  readonly [openedByTheLayer]: true;
};

export interface ObjectLayer {
  head(bucket: string, key: ObjectKey): Promise<Result<ObjectInfo>>;
  open(bucket: string, key: ObjectKey): Promise<Result<OpenObject>>;
  list(bucket: string, query: ListQuery): Promise<Result<ListPage>>;
  put(bucket: string, key: ObjectKey, meta: PutMeta, body: SizedBody, commit?: UploadCommit): Promise<Result<ObjectInfo>>;
  admitsOverwrite(bucket: string, key: ObjectKey, meta: PutMeta): Promise<Result<void>>;
  delete(bucket: string, key: ObjectKey, check?: (info: ObjectInfo) => CompatError | null): Promise<Result<void>>;
  /** `stored` is false for an object that only the bucket's upstream has. */
  grant(bucket: string, key: ObjectKey): Promise<Result<ObjectGrant & { stored: boolean }>>;
  changeGrant(bucket: string, key: ObjectKey, authorizedRequest: () => Promise<Result<GrantRequest>>): Promise<Result<ObjectGrant>>;
  /** Change the object's metadata, never its bytes, access or generation. */
  editMetadata(bucket: string, key: ObjectKey, authorizedRequest: () => Promise<Result<EditRequest>>): Promise<Result<ObjectInfo>>;
  /**
   * Write an upstream's object under a key that names nothing yet, with the
   * bucket's default access. `conflict` when the key came to name something.
   */
  importObject(bucket: string, key: ObjectKey, meta: Pick<PutMeta, "contentType" | "contentEncoding" | "userMeta" | "access">, body: SizedBody, step: ImportHold): Promise<Result<ObjectInfo>>;
}

export type EditRequest = {
  /** What the metadata becomes, or how it is refused, given the object it applies to. */
  edit(current: ObjectInfo): Result<MetadataEdit>;
};

export type ImportHold = {
  attempt: ImportAttempt;
  upstream: string;
  verifiedBy: ImportCheck;
  since: number;
  heartbeat(): Promise<boolean>;
  /** Asked once the bytes are stored: whether the key may still be bound to them with the access they were given. */
  stillFits(): Promise<boolean>;
};

export const HOLD_STALE_MS = 10 * 60 * 1000;

const HEARTBEAT_MS = HOLD_STALE_MS / 4;

/**
 * Each listed object costs a few point reads, and a Worker invocation may run
 * at most 1,000 D1 queries, so a page stops short of GCS's 1,000 items. The
 * client follows `nextPageToken` either way.
 */
export const LIST_PAGE_CAP = 200;

/** A first write may find a deleted asset's row, or another writer's, under the key and then under its folder. */
const CLAIM_ATTEMPTS = 3;

type Held = Extract<NewKeyClaim, { kind: "claimed" }>;

const fail = (error: CompatError): { ok: false; error: CompatError } => ({ ok: false, error });

const LENGTH_MISMATCH: CompatError = { code: "invalid", message: "The request body does not match its Content-Length." };

const ACCESS_CONTRADICTED: CompatError = {
  code: "invalid", message: "The ACL differs from the object's current access; a new version keeps the object's access.",
};

const ENTRY_HAS_NO_ACL: CompatError = {
  code: "conflict", message: "The object is an entry of a mounted archive and has the archive's access. Change the archive's ACL instead.",
};

const ENTRY_HAS_NO_METADATA: CompatError = {
  code: "conflict", message: "The object is an entry of a mounted archive and has no metadata of its own.",
};

const NOT_IMPORTED: CompatError = {
  code: "conflict", message: "The object is still in the bucket's upstream and is not being imported, so it cannot be changed here.",
};

const KEY_IS_TAKEN: CompatError = { code: "conflict", message: "The key already names an object." };

type Described = { kind: "stored"; bucket: CompatBucket; r: Resolved; info: ObjectInfo } | ({ kind: "upstream" } & UpstreamHit);

/** The largest object S3 and Cloud Storage hold. */
const LARGEST_OBJECT_BYTES = 5 * 1024 ** 4;

/** The largest object one write can store. */
export function largestStored({ limits }: Pick<ObjectLayerDeps, "limits">): number {
  return Math.min(LARGEST_OBJECT_BYTES, limits.storedBytesPerRequest ?? Infinity);
}

/** The largest object one request can both hash and store. */
export function largestHashed(deps: Pick<ObjectLayerDeps, "limits">): number {
  return Math.min(largestStored(deps), deps.limits.hashedBytesPerRequest ?? Infinity);
}

/** Whether one request can hash `size` bytes within its processor time. */
export function hashable(deps: Pick<ObjectLayerDeps, "limits">, size: number): boolean {
  return size <= largestHashed(deps);
}

export async function authorizeBucket(
  deps: Pick<ObjectLayerDeps, "compat" | "serviceAuthorizer" | "projects">, service: ServicePrincipal, raw: string, action: ProjectAction,
): Promise<Result<{ bucket: CompatBucket; project: Project }>> {
  const name = parseBucketName(raw);
  const bucket = name ? await deps.compat.findBucket(name) : null;
  if (!bucket) return fail({ code: "no_such_bucket" });
  const decision = await authorizeService(
    { authorizer: deps.serviceAuthorizer, projects: deps.projects },
    service,
    { projectId: bucket.projectId, bucket: bucket.name },
    action,
  );
  if (!decision.ok) return fail({ code: decision.reason === "forbidden" ? "forbidden" : "no_such_bucket" });
  return { ok: true, value: { bucket, project: decision.value } };
}

/** The caller as it is now: its credential may have been revoked, or given a lower role, since the request began. */
export async function currentService(
  compat: Pick<ObjectLayerDeps["compat"], "findCredential" | "accessKeys">, service: ServicePrincipal, now: number,
): Promise<ServicePrincipal> {
  const id = service.id as CredentialId;
  const credential = await compat.findCredential(id) ?? await compat.accessKeys.find(id);
  if (!credential) return { ...service, revokedAt: now };
  const role = service.grant.role === "viewer" ? "viewer" : credential.role;
  return { ...service, grant: { ...service.grant, role }, revokedAt: credential.revokedAt };
}

declare const locatedWithoutAuthorization: unique symbol;

export type UnauthorizedLookup = {
  readonly assetId: string;
  /** Set when the key names an entry of the asset, or none: only a reader granted the asset may ask which. */
  readonly entry: MountedEntry | null;
  readonly [locatedWithoutAuthorization]: true;
};

const NO_ASSET_ID = "no-such-asset";

export interface ObjectReader {
  /** A key that names no object locates an asset ID that does not exist, so a miss does a refusal's reads. */
  locate(bucket: BucketName, key: ObjectKey): Promise<UnauthorizedLookup>;
  /** What the bucket's upstream shows anyone under a key that was a miss here. */
  locateUpstream(bucket: BucketName, key: ObjectKey): Promise<Result<UpstreamHit | null>>;
}

export function objectReader(
  deps: BindingDeps & Pick<ObjectLayerDeps, "storage" | "archives" | "compatUpstreams">, now: () => number = Date.now,
): ObjectReader {
  return {
    async locateUpstream(name, key) {
      const bucket = await deps.compat.findBucket(name);
      return bucket ? askUpstreamPublicly(deps, bucket, key, now()) : { ok: true, value: null };
    },

    async locate(name, key) {
      const bucket = await deps.compat.findBucket(name);
      const { exact, inFolder } = await bindingsAt(deps, { name, mount: bucket?.mount ?? null }, key);
      const binding = exact ?? inFolder?.binding;
      const found = await loadBound(deps, { projectId: bucket?.projectId ?? "" }, { assetId: bucket && binding ? binding.assetId : NO_ASSET_ID });
      const entry = bucket?.mount && inFolder && !exact && found && inFolder.name !== found.asset.filename
        ? entryLocator(deps, bucket, inFolder.binding, bucket.mount.strip, key)
        : null;
      return { assetId: found?.asset.id ?? NO_ASSET_ID, entry } as UnauthorizedLookup;
    },
  };
}

export function objectLayer(base: ObjectLayerDeps, service: ServicePrincipal, now: () => number = Date.now): ObjectLayer {
  const deps = { ...base, ...base.recordAs({ type: "service", id: service.id }) };
  const { compat } = deps;
  /** An object is stored at its asset's own key, which the ledger reserves until the row is written (ADR-017 §5). */
  const atOwnKey = { refs: deps.blobRefs, scope: null };
  const authorized = (raw: string, action: ProjectAction, as = service) => authorizeBucket(deps, as, raw, action);
  const resolve = (bucket: CompatBucket, key: ObjectKey) => resolveKey(deps, bucket, key);

  async function allowedNow(bucket: CompatBucket, actions: ProjectAction[]): Promise<CompatBucket> {
    const caller = await currentService(compat, service, now());
    let current = bucket;
    for (const action of actions) {
      const auth = await authorized(bucket.name, action, caller);
      if (!auth.ok) throw new NoLongerAllowed(auth.error);
      current = auth.value.bucket;
    }
    return current;
  }

  /** A body can take long to arrive, so nothing read before it decides the write. */
  async function mayStillCreate(bucket: CompatBucket, meta: PutMeta): Promise<void> {
    const current = await allowedNow(bucket, ["create_asset"]);
    // A new try reads the bucket's new default.
    if (meta.access === null && bucket.defaultObjectAccess === "public" && current.defaultObjectAccess !== "public") {
      throw new NoLongerAllowed({ code: "busy" });
    }
  }

  async function mayStillOverwrite(bucket: CompatBucket, meta: PutMeta, { id }: AssetMetadata): Promise<void> {
    await allowedNow(bucket, ["create_asset", "update_asset"]);
    const current = meta.access === null ? null : await deps.metadata.find(id);
    if (current && accessModeOf(current) !== meta.access) throw new NoLongerAllowed(ACCESS_CONTRADICTED);
  }

  async function describeAll(bucket: CompatBucket, objects: Resolved[]): Promise<ObjectInfo[]> {
    const records = await compat.records(bucket.name, objects.map((r) => ({ objectRef: refOf(r), assetId: r.asset.id })));
    return objects.flatMap((r) => {
      const record = records.get(refOf(r));
      return record ? [resolvedInfo(bucket, r, record)] : [];
    });
  }

  async function describe(bucket: CompatBucket, r: Resolved): Promise<ObjectInfo | null> {
    return (await describeAll(bucket, [r]))[0] ?? null;
  }

  async function recordWrite(bucket: CompatBucket, ref: Omit<RecordRef, "hashes">, hashes: ExactHashes): Promise<VersionRecord> {
    const record = (await compat.records(bucket.name, [{ ...ref, hashes }])).get(ref.objectRef);
    if (!record) throw new Error(`bucket ${bucket.name} is gone`);
    return record;
  }

  async function writeVersion(
    bucket: CompatBucket, key: ObjectKey, scopes: string[], meta: PutMeta, body: SizedBody, live: ResolvedFile,
    held?: { versionId: string; publish: Publishing<AssetVersion>; lost(): boolean },
  ): Promise<Result<ObjectInfo>> {
    const { asset } = live;
    const checked = lengthCheckedBody(body);
    const versionId = held?.versionId ?? generateId();
    await recordOwed(bucket, key, { assetId: asset.id, versionId }, meta.userMeta);
    const writes: Pick<AtomicWrites, "createVersion"> = {
      async createVersion(input) {
        await mayStillOverwrite(bucket, meta, asset);
        return deps.writes.createVersion(input);
      },
    };
    let result: UploadVersionResult | null;
    try {
      result = await uploadVersion(deps.metadata, writes, deps.storage, asset.id, fileOf(key, meta, body, checked.stream), deps.baseUrl, {
        extractionQueue: deps.extractionQueue,
        thumbnailQueue: deps.thumbnailQueue,
        usageScopes: scopes,
        siteHostSuffix: deps.siteHostSuffix,
        archiveSettings: deps.archiveSettings,
        userMeta: meta.userMeta,
        versionId,
        ...(held
          ? { publish: held.publish }
          : { replaces: replacedBy(meta, live) ?? null, blob: atOwnKey }),
      });
    } catch (e) {
      if (e instanceof NotCurrent) return fail({ code: "precondition_failed" });
      if (e instanceof NoLongerAllowed) return fail(e.refusal);
      if (e instanceof HoldLost || held?.lost()) return fail({ code: "busy" });
      if (checked.lengthMismatched()) return fail(LENGTH_MISMATCH);
      if (e instanceof NotGzipError) return fail({ code: "invalid", message: `${e.message}.` });
      throw e;
    }
    if (!result) return fail({ code: (await compat.findBucket(bucket.name)) ? "busy" : "no_such_bucket" });
    const hashes = await checked.digest();
    if (result.generation !== undefined) return { ok: true, value: infoOf(bucket, key, asset, result.version, { generation: result.generation, hashes }) };
    const stored = await recordWrite(bucket, { objectRef: result.version.id, assetId: asset.id }, hashes);
    return { ok: true, value: infoOf(bucket, key, asset, result.version, stored) };
  }

  async function writeAsset(
    bucket: CompatBucket, key: ObjectKey, scopes: string[], meta: PutMeta, body: SizedBody, held: Held, commit?: UploadCommit, step?: ImportHold,
  ): Promise<Result<ObjectInfo>> {
    const owner = commit ? { since: commit.ownedSince, heartbeat: commit.heartbeat } : step;
    const beat = owner
      ? beating(body.stream, owner.since, async () => (await compat.renewClaim(bucket.name, held.key, held.token, now())) && owner.heartbeat())
      : null;
    if (beat) body = { ...body, stream: beat.stream };
    const checked = lengthCheckedBody(body);
    const id = commit?.assetId ?? step?.attempt.assetId ?? generateId();
    if (!step) await recordOwed(bucket, key, { assetId: id, versionId: null }, meta.userMeta);
    const writes: Pick<AtomicWrites, "createAsset"> = {
      async createAsset(input) {
        // An import has no credential, and checks its own terms before it binds.
        if (!step) await mayStillCreate(bucket, meta);
        return deps.writes.createAsset(input);
      },
    };
    try {
      const { asset, generation } = await uploadAsset(writes, deps.storage, fileOf(key, meta, body, checked.stream), deps.ttlSeconds, deps.baseUrl, {
        projectId: bucket.projectId,
        extractionQueue: deps.extractionQueue,
        thumbnailQueue: deps.thumbnailQueue,
        usageScopes: scopes,
        siteHostSuffix: deps.siteHostSuffix,
        archiveSettings: deps.archiveSettings,
        userMeta: meta.userMeta,
        access: meta.access ?? bucket.defaultObjectAccess,
        id,
        ...(commit
          ? {
            publish: {
              of: (asset) => publishing(bucket, key, commit, { kind: "claim", key: held.key, token: held.token, assetId: asset.id }, asset, null),
              applied: async () => (await deps.metadata.find(id)) !== null,
            },
          }
          : { blob: atOwnKey }),
      });
      const hashes = await checked.digest();
      if (generation !== undefined) return { ok: true, value: infoOf(bucket, key, asset, null, { generation, hashes }) };
      return await bindAsset(bucket, key, scopes, held, asset, hashes, step);
    } catch (e) {
      await compat.releaseClaim(bucket.name, held.key, held.token);
      if (e instanceof NoLongerAllowed) return fail(e.refusal);
      if (e instanceof ProjectGone) return fail({ code: "no_such_bucket" });
      if (e instanceof HoldLost || beat?.lost()) return fail({ code: "busy" });
      if (checked.lengthMismatched()) return fail(LENGTH_MISMATCH);
      if (e instanceof NotGzipError) return fail({ code: "invalid", message: `${e.message}.` });
      throw e;
    }
  }

  async function bindAsset(
    bucket: CompatBucket, key: ObjectKey, scopes: string[], held: Held, asset: AssetMetadata, hashes: ExactHashes, step?: ImportHold,
  ): Promise<Result<ObjectInfo>> {
    try {
      const stored = await recordWrite(bucket, { objectRef: asset.id, assetId: asset.id }, hashes);
      const info = infoOf(bucket, key, asset, null, stored);
      const bound = step
        ? await step.stillFits() && await compat.imports.bind(step.attempt, held, {
          upstream: step.upstream, verifiedBy: step.verifiedBy, unless: hiding(bucket.mount, key), now: now(),
        })
        : await compat.bind(bucket.name, held.key, held.token, asset.id);
      if (bound) return { ok: true, value: info };
      // A step that no longer fits still holds the key, which its next try needs.
      if (step) await compat.releaseClaim(bucket.name, held.key, held.token);
    } catch (e) {
      // The bind may have been stored although the call failed, and a later write may already use the asset.
      // Without its claim, a bind that is still on its way finds no row to fill.
      const boundTo = await compat.releaseClaim(bucket.name, held.key, held.token)
        .then(() => compat.findBinding(bucket.name, held.key))
        .then((b) => b?.assetId, () => asset.id);
      if (boundTo !== asset.id) await removeAsset(asset, scopes);
      throw e;
    }
    await removeAsset(asset, scopes);
    return fail({ code: "busy" });
  }

  async function overwrite(
    raw: string, bucket: CompatBucket, target: ResolvedFile, scopes: string[], meta: PutMeta, body: SizedBody, commit?: UploadCommit,
  ): Promise<Result<ObjectInfo>> {
    const { key } = target;
    const update = await authorized(raw, "update_asset");
    if (!update.ok) return update;
    return leased(bucket, target.binding.key, async (lease) => {
      const found = await resolve(bucket, key);
      if (!found.ok) return found;
      const live = found.value;
      if (live?.kind !== "file" || live.binding.key !== target.binding.key) return fail({ code: "busy" });
      if (!commit) return preconditioned(bucket, meta, live, () => writeVersion(bucket, key, scopes, meta, body, live));
      return commitVersion(bucket, scopes, meta, body, live, commit, lease);
    });
  }

  async function refusal(bucket: CompatBucket, meta: PutMeta, live: ResolvedFile): Promise<CompatError | null> {
    if (meta.ifGenerationMatch !== null && meta.ifGenerationMatch !== (await describe(bucket, live))?.generation) {
      return { code: "precondition_failed" };
    }
    return meta.access !== null && meta.access !== accessModeOf(live.asset) ? ACCESS_CONTRADICTED : null;
  }

  async function preconditioned(
    bucket: CompatBucket, meta: PutMeta, live: ResolvedFile, write: () => Promise<Result<ObjectInfo>>,
  ): Promise<Result<ObjectInfo>> {
    const refused = await refusal(bucket, meta, live);
    return refused ? fail(refused) : write();
  }

  async function commitVersion(
    bucket: CompatBucket, scopes: string[], meta: PutMeta, body: SizedBody, live: ResolvedFile, commit: UploadCommit, lease: LeaseToken,
  ): Promise<Result<ObjectInfo>> {
    const { key, binding } = live;
    if (commit.overwritingAssetId !== null && commit.overwritingAssetId !== live.asset.id) return fail({ code: "precondition_failed" });
    return preconditioned(bucket, meta, live, async () => {
      if (commit.overwritingAssetId === null && !(await commit.overwrite(live.asset.id))) return fail({ code: "busy" });
      const beat = beating(body.stream, commit.ownedSince, async () => (await compat.renewLease(bucket.name, binding.key, lease, now())) && commit.heartbeat());
      return writeVersion(bucket, key, scopes, meta, { ...body, stream: beat.stream }, live, {
        versionId: commit.versionId,
        publish: {
          of: (version) => publishing(bucket, key, commit, {
            kind: "lease", key: binding.key, token: lease, assetId: live.asset.id, replaces: replacedBy(meta, live),
          }, live.asset, version),
          applied: async () => (await deps.versions.find(commit.versionId)) !== null,
        },
        lost: beat.lost,
      });
    });
  }

  function publishing(
    bucket: CompatBucket, key: ObjectKey, commit: UploadCommit, hold: Omit<CompatPublish["hold"], "bucket">,
    asset: AssetMetadata, version: AssetVersion | null,
  ): CompatPublish {
    const current = version ?? asset;
    return {
      upload: commit.hold(),
      hold: { ...hold, bucket: bucket.name },
      record: { objectRef: current.id, hashes: commit.hashes },
      result: unissued(infoOf(bucket, key, asset, version, { generation: 0, hashes: commit.hashes })),
      reclaim: commit.leftovers(),
    };
  }

  /** Recorded before the write, so a crash cannot lose it. One whose version never appears is dropped when it comes due. */
  async function recordOwed(
    bucket: CompatBucket, key: ObjectKey, version: { assetId: string; versionId: string | null }, userMeta: Record<string, string>,
  ): Promise<void> {
    const owed = owedNotice(deps.compatNotice, bucket, key, version, userMeta);
    if (owed) await compat.notices.add(owed, now());
  }

  function takeLease(bucket: CompatBucket, key: BindingKey, token: LeaseToken): Promise<boolean> {
    const at = now();
    return compat.lease(bucket.name, key, token, at, at - HOLD_STALE_MS);
  }

  function beating(
    source: ReadableStream<Uint8Array>, since: number, beat: () => Promise<boolean>,
  ): { stream: ReadableStream<Uint8Array>; lost(): boolean } {
    const reader = source.getReader();
    let last = since;
    let lost = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (now() - last >= HEARTBEAT_MS) {
          lost = !(await beat());
          if (lost) throw new HoldLost();
          last = now();
        }
        const { done, value } = await reader.read().catch((e) => {
          if (e instanceof HoldLost) lost = true;
          throw e;
        });
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
    return { stream, lost: () => lost };
  }

  async function leased<T>(bucket: CompatBucket, key: BindingKey, work: (token: LeaseToken) => Promise<Result<T>>): Promise<Result<T>> {
    const token = newLeaseToken();
    if (!(await takeLease(bucket, key, token))) return fail({ code: "busy" });
    try {
      return await work(token);
    } finally {
      await compat.releaseLease(bucket.name, key, token);
    }
  }

  async function removeAsset(asset: AssetMetadata, scopes: string[], ifCurrent?: string): Promise<void> {
    await deleteAsset(deps.writes, deps.storage, asset, {
      usageScopes: scopes, ifCurrent,
      pendingCleanup: deps.pendingCleanup,
      siteHosts: siteHostDepsFrom(deps),
    });
  }

  /** The binding a delete of `key` acts on, with its asset unless that is gone. Null for an entry and for a key that names nothing. */
  async function deletable(bucket: CompatBucket, key: ObjectKey): Promise<{ key: BindingKey; assetId: string; asset: AssetMetadata | null } | null> {
    const { exact, inFolder } = await bindingsAt(deps, bucket, key);
    const binding = exact ?? inFolder?.binding;
    if (!binding) return null;
    const found = await deps.metadata.find(binding.assetId);
    const asset = found?.projectId === bucket.projectId ? found : null;
    return exact || !asset || inFolder?.name === asset.filename ? { key: binding.key, assetId: binding.assetId, asset } : null;
  }

  async function resolvedOf(bucket: CompatBucket, item: Listed): Promise<Resolved | null> {
    if (item.kind === "resolved") return item.object;
    const bound = await loadBound(deps, bucket, item.binding);
    return bound && { kind: "file", key: item.key, ...bound };
  }

  async function described(raw: string, key: ObjectKey, action: ProjectAction, as = service, use: "metadata" | "entry" = "metadata"): Promise<Result<Described>> {
    const auth = await authorized(raw, action, as);
    if (!auth.ok) return auth;
    const { bucket } = auth.value;
    const found = await resolveKey(deps, bucket, key, use);
    if (found.ok && found.value) {
      const info = await describe(bucket, found.value);
      return info ? { ok: true, value: { kind: "stored", bucket, r: found.value, info } } : fail({ code: "no_such_key" });
    }
    const hit = await askUpstream(deps, bucket, key, now());
    if (!hit.ok) return hit;
    if (hit.value) return { ok: true, value: { kind: "upstream", ...hit.value } };
    return found.ok ? fail({ code: "no_such_key" }) : found;
  }

  /** `described` for a change. What only the upstream has can be changed once it is imported, for which it is queued. */
  async function changeable(raw: string, key: ObjectKey, as = service): Promise<Result<Extract<Described, { kind: "stored" }>>> {
    const found = await described(raw, key, "update_asset", as);
    if (!found.ok) return found;
    if (found.value.kind === "stored") return { ok: true, value: found.value };
    return fail(await found.value.arriving() ? { code: "busy" } : NOT_IMPORTED);
  }

  /** The generation a write onto `key`, which names nothing here, is conditioned on: 0 unless the upstream shows it. */
  async function upstreamGeneration(bucket: CompatBucket, key: ObjectKey): Promise<Result<number>> {
    const hit = await askUpstream(deps, bucket, key, now());
    return hit.ok ? { ok: true, value: hit.value?.info.generation ?? 0 } : hit;
  }

  async function open(raw: string, key: ObjectKey): Promise<Result<OpenObject>> {
    const found = await described(raw, key, "read_asset", service, "entry");
    if (!found.ok) return found;
    if (found.value.kind === "upstream") {
      const { info, locate } = found.value;
      return { ok: true, value: { info, locate } as Omit<OpenObject, typeof openedByTheLayer> as OpenObject };
    }
    const { r, info } = found.value;
    const locate = r.kind === "entry"
      ? (asked: Asked) => locateEntry(deps, r.archive, r.entry.path, asked)
      : () => locateMain(deps.storage, assetLayouts(r.asset, r.version)[0]);
    return { ok: true, value: { info, locate } as Omit<OpenObject, typeof openedByTheLayer> as OpenObject };
  }

  return {
    async head(raw, key) {
      const found = await described(raw, key, "read_asset");
      return found.ok ? { ok: true, value: found.value.info } : found;
    },

    open,

    async list(raw, query) {
      const auth = await authorized(raw, "read_asset");
      if (!auth.ok) return auth;
      const { bucket } = auth.value;
      const page = await listObjects(deps, bucket, { ...query, maxResults: Math.min(query.maxResults, LIST_PAGE_CAP) });
      if (!page.ok) return page;
      const { objects: listed, prefixes, nextPageToken } = page.value;
      const loaded = await Promise.all(listed.map((item) => resolvedOf(bucket, item)));
      const objects = await describeAll(bucket, loaded.filter((r): r is Resolved => r !== null));
      return { ok: true, value: { objects, prefixes, nextPageToken } };
    },

    async put(raw, key, meta, body, commit) {
      const auth = await authorized(raw, "create_asset");
      if (!auth.ok) return auth;
      const { bucket, project } = auth.value;
      if (!commit && !hashable(deps, body.size)) return fail({ code: "too_large" });
      const scopes = scopesOf(project);
      if (!commit) await deps.storageUsage.admit(scopes, body.size);
      for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
        const found = await resolve(bucket, key);
        if (!found.ok) return found;
        const live = found.value;
        if (live?.kind === "entry") return fail(ENTRY_IS_READ_ONLY);
        if (commit?.overwritingAssetId && live?.asset.id !== commit.overwritingAssetId) return fail({ code: "precondition_failed" });
        if (live) return overwrite(raw, bucket, live, scopes, meta, body, commit);
        if (meta.ifGenerationMatch !== null) {
          const current = await upstreamGeneration(bucket, key);
          if (!current.ok) return current;
          if (meta.ifGenerationMatch !== current.value) return fail({ code: "precondition_failed" });
        }
        const at = now();
        const claim = await claimNewKey(deps, bucket, key, { now: at, staleBefore: at - HOLD_STALE_MS });
        switch (claim.kind) {
          case "claimed": return writeAsset(bucket, key, scopes, meta, body, claim, commit);
          case "busy": return fail({ code: "busy" });
          case "refused": return fail(claim.error);
          case "retry": continue;
        }
      }
      return fail({ code: "busy" });
    },

    async admitsOverwrite(raw, key, meta) {
      const auth = await authorized(raw, "create_asset");
      if (!auth.ok) return auth;
      const found = await resolve(auth.value.bucket, key);
      if (!found.ok) return found;
      const live = found.value;
      const refused = live?.kind === "entry" ? ENTRY_IS_READ_ONLY : live && await refusal(auth.value.bucket, meta, live);
      return refused ? fail(refused) : { ok: true, value: undefined };
    },

    async delete(raw, key, check) {
      const auth = await authorized(raw, "delete_asset");
      if (!auth.ok) return auth;
      const { bucket, project } = auth.value;
      const bury = async () => {
        if (bucket.upstream !== null) await compat.tombstones.add(bucket.name, buried(bucket.mount, key), now());
      };
      let target = await deletable(bucket, key);
      if (check && !target) {
        const { inFolder } = await bindingsAt(deps, bucket, key);
        const found = await resolve(bucket, key);
        if (!found.ok) return found;
        if (found.value?.kind === "entry") return fail({ code: "not_implemented", what: "conditional archive entry deletion" });
        if (found.value) return fail({ code: "busy" });
        const hit = await askUpstream(deps, bucket, key, null);
        if (!hit.ok) return hit;
        if (!hit.value) return fail({ code: "no_such_key" });
        const error = check(hit.value.info);
        if (error) return fail(error);
        const added = await compat.tombstones.addIfUnbound(bucket, key, inFolder?.binding.assetId ?? null, now());
        return added ? { ok: true, value: undefined } : fail({ code: "busy" });
      }
      if (!target) {
        // An import cannot bind the key after this, and one that bound it just before is found now.
        await bury();
        target = bucket.upstream === null ? null : await deletable(bucket, key);
      }
      if (!target) return { ok: true, value: undefined };
      const { key: row } = target;
      return leased(bucket, row, async () => {
        if (check) {
          const found = await resolve(bucket, key);
          if (!found.ok) return found;
          const live = found.value;
          if (!live) return fail({ code: "no_such_key" });
          if (live.kind !== "file" || live.binding.key !== row) return fail({ code: "busy" });
          const info = await describe(bucket, live);
          if (!info) return fail({ code: "no_such_key" });
          const error = check(info);
          if (error) return fail(error);
          try {
            await removeAsset(live.asset, scopesOf(project), refOf(live));
          } catch (e) {
            if (e instanceof NotCurrent) return fail({ code: "precondition_failed" });
            throw e;
          }
          return { ok: true, value: undefined };
        }
        const held = await deletable(bucket, key);
        if (held && held.key !== row) return fail({ code: "busy" });
        // Before the object goes, so that a delete cut short leaves the upstream's hidden.
        await bury();
        if (!held) return { ok: true, value: undefined };
        if (held.asset) await removeAsset(held.asset, scopesOf(project));
        else await compat.deleteBinding(bucket.name, held.key, held.assetId);
        return { ok: true, value: undefined };
      });
    },

    async grant(raw, key) {
      const found = await described(raw, key, "read_asset");
      if (!found.ok) return found;
      const { value } = found;
      return value.kind === "upstream"
        ? { ok: true, value: { info: value.info, public: value.public, stored: false } }
        : { ok: true, value: { info: value.info, public: accessModeOf(value.r.asset) === "public", stored: true } };
    },

    async changeGrant(raw, key, authorizedRequest) {
      const before = await changeable(raw, key);
      if (!before.ok) return before;
      const asked = await authorizedRequest();
      if (!asked.ok) return asked;
      // The body can arrive long after the first check, so nothing read before it decides.
      const found = await changeable(raw, key, await currentService(compat, service, now()));
      if (!found.ok) return found;
      const { r, info } = found.value;
      const seen = before.value.r.asset;
      if (r.asset.id !== seen.id || accessModeOf(r.asset) !== accessModeOf(seen)) return fail({ code: "busy" });
      if (r.kind === "entry") return fail(ENTRY_HAS_NO_ACL);
      const decision = decideGrant(accessModeOf(r.asset), asked.value);
      if (decision.kind === "refuse") return fail({ code: decision.error });
      if (decision.kind === "unchanged") return { ok: true, value: { info, public: decision.public } };
      const set = await setAssetAccess(deps.metadata, r.asset, { access: decision.access }, { signingSecret: undefined, from: decision.from });
      if (!set.ok && set.code === "access_changed") return fail({ code: "busy" });
      if (!set.ok) throw new Error(`setting ${r.asset.id} ${decision.access}: ${set.detail}`);
      return { ok: true, value: { info, public: decision.access === "public" } };
    },

    async editMetadata(raw, key, authorizedRequest) {
      const before = await changeable(raw, key);
      if (!before.ok) return before;
      const asked = await authorizedRequest();
      if (!asked.ok) return asked;
      const found = await changeable(raw, key, await currentService(compat, service, now()));
      if (!found.ok) return found;
      const { bucket, r, info } = found.value;
      if (r.kind === "entry") return fail(ENTRY_HAS_NO_METADATA);
      const edit = asked.value.edit(info);
      if (!edit.ok) return edit;
      const target = { assetId: r.asset.id, versionId: r.version?.id ?? null };
      const owed = owedNotice(deps.compatNotice, bucket, key, target, edited(info.userMeta, edit.value));
      const userMeta = await deps.writes.editUserMeta({ target, edit: edit.value, notice: owed, now: now() });
      return userMeta ? { ok: true, value: { ...info, userMeta: stringMeta(userMeta) } } : fail({ code: "busy" });
    },

    async importObject(raw, key, meta, body, step) {
      const auth = await authorized(raw, "create_asset");
      if (!auth.ok) return auth;
      const { bucket, project } = auth.value;
      const found = await resolve(bucket, key);
      if (!found.ok) return found;
      if (found.value) return fail(KEY_IS_TAKEN);
      const at = now();
      const claim = await claimNewKey(deps, bucket, key, { now: at, staleBefore: at - HOLD_STALE_MS });
      if (claim.kind === "refused") return fail(claim.error);
      if (claim.kind !== "claimed") return fail({ code: "busy" });
      return writeAsset(bucket, key, scopesOf(project), { ...meta, ifGenerationMatch: null }, body, claim, undefined, step);
    },
  };
}

/** What allowed a write when it began no longer does. Thrown between the bytes and the row, so they are dropped like those of any failed write. */
class NoLongerAllowed extends Error {
  constructor(readonly refusal: CompatError) {
    super(`the write is refused at its end: ${refusal.code}`);
  }
}

type LengthChecked = { stream: ReadableStream<Uint8Array>; lengthMismatched(): boolean };

export function lengthChecked(stream: ReadableStream<Uint8Array>, size: number): LengthChecked {
  let seen = 0;
  let mismatch = false;
  const mismatchError = () => {
    mismatch = true;
    return new Error(`body length differs from the declared ${size} bytes`);
  };
  const counted = stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.length;
      if (seen > size) throw mismatchError();
      controller.enqueue(chunk);
    },
    flush() {
      if (seen !== size) throw mismatchError();
    },
  }));
  return { stream: counted, lengthMismatched: () => mismatch };
}

type LengthCheckedBody = Pick<HashingStream, "stream" | "digest"> & { lengthMismatched(): boolean };

function lengthCheckedBody(body: SizedBody): LengthCheckedBody {
  const counted = lengthChecked(body.stream, body.size);
  const known = body.hashes;
  const hashed = known ? { stream: counted.stream, digest: async () => known } : hashingStream(counted.stream);
  return { ...hashed, lengthMismatched: counted.lengthMismatched };
}

function refOf(r: Resolved): string {
  return r.version?.id ?? r.asset.id;
}

/** What a conditional overwrite of `live` replaces. The body can arrive long after the condition was checked. */
function replacedBy(meta: PutMeta, live: ResolvedFile): string | undefined {
  return meta.ifGenerationMatch === null ? undefined : refOf(live);
}

/** `info` before its publish issues the generation. */
function unissued({ generation: _, ...info }: ObjectInfo): Omit<ObjectInfo, "generation"> {
  return info;
}

export function scopesOf(project: Project): string[] {
  return project.workspaceId ? [`project:${project.id}`, `workspace:${project.workspaceId}`] : [`project:${project.id}`];
}

function filenameOf(key: ObjectKey): string {
  return key.split("/").filter(Boolean).pop() ?? "object";
}

function fileOf(key: ObjectKey, meta: PutMeta, body: SizedBody, stream: ReadableStream<Uint8Array>) {
  return {
    name: filenameOf(key),
    type: meta.contentType,
    body: stream,
    size: body.size,
    ...(meta.contentEncoding && { contentEncoding: meta.contentEncoding }),
  };
}

function stringMeta(meta: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta ?? {})) out[k] = typeof v === "string" ? v : JSON.stringify(v);
  return out;
}

export function edited(meta: Record<string, string>, edit: MetadataEdit): Record<string, string> {
  if (edit.mode === "replace") return edit.values;
  return Object.fromEntries(Object.entries({ ...meta, ...edit.values }).filter((entry): entry is [string, string] => entry[1] !== null));
}

function resolvedInfo(bucket: CompatBucket, r: Resolved, record: VersionRecord): ObjectInfo {
  const info = infoOf(bucket, r.key, r.asset, r.version, record);
  if (r.kind === "file") return info;
  return {
    ...info,
    size: r.entry.size,
    contentType: r.entry.contentType,
    contentEncoding: null,
    etag: `${info.etag}-${r.entry.crc32.toString(16).padStart(8, "0")}`,
    hashes: null,
    userMeta: {},
  };
}

function infoOf(
  bucket: CompatBucket, key: ObjectKey, asset: AssetMetadata, version: AssetVersion | null, record: VersionRecord,
): ObjectInfo {
  const current = version ?? asset;
  return {
    bucket: bucket.name,
    key,
    size: current.size,
    contentType: storedMediaType(current.contentType),
    contentEncoding: current.contentEncoding ?? null,
    generation: record.generation,
    metageneration: 1,
    etag: version?.id ?? asset.id,
    created: new Date(current.createdAt),
    updated: new Date(current.createdAt),
    hashes: record.hashes,
    userMeta: stringMeta(current.userMeta),
  };
}
