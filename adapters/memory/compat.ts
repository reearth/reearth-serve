import type {
  Binding, BindingKind, BucketName, CompatBucket, CompatCredential, CredentialId,
  UploadId, UploadPhase, UploadSession,
} from "../../core/compat/model";
import {
  BUCKET_QUOTA, BucketQuotaReached, generationSeed, OPEN_UPLOADS_PER_CREDENTIAL, newClaimToken, type BindingKey, type ClaimResult, type ClaimToken, type CompatPublish, type CompatStore,
  type BucketPatch, type BucketUpdate, type DeleteBucketResult, type LeaseToken, type RecordRef, type VersionRecord,
} from "../../core/compat/repository";
import { ProjectGone } from "../../core/asset/repository";
import { isServiceRole } from "../../core/auth/types";
import { MemoryAccessKeyStore, MemoryUploadPartStore } from "./compat-s3";
import { dropRowsOf, MemoryImportStore, MemoryNoticeStore, MemoryTombstoneStore } from "./compat-upstream";
import { archiveContentOf } from "../../core/compat/tombstones";

export type VersionsOf = (assetId: string) => { id: string; version: number }[];

type Row = {
  bucket: BucketName; key: string; kind: BindingKind; assetId: string | null; claimedAt: number; claimToken: ClaimToken;
  lease: { token: LeaseToken; at: number } | null;
};

export class MemoryCompatStore implements CompatStore {
  readonly buckets = new Map<string, CompatBucket>();
  readonly bindings = new Map<string, Row>();
  readonly hashes = new Map<string, { assetId: string; record: VersionRecord }>();
  readonly generations = new Map<string, number>();
  readonly credentials = new Map<string, CompatCredential>();
  readonly uploads = new Map<string, UploadSession>();

  readonly accessKeys = new MemoryAccessKeyStore((bucket) => this.buckets.get(bucket)?.projectId);
  readonly parts = new MemoryUploadPartStore(this.uploads);
  readonly tombstones = new MemoryTombstoneStore((bucket, key) => this.bindings.get(rowKey(bucket, key)), this.buckets);
  readonly notices = new MemoryNoticeStore();
  readonly imports = new MemoryImportStore((bucket, key, token, assetId) => {
    const row = this.bindings.get(rowKey(bucket, key));
    if (!row || row.assetId !== null || row.claimToken !== token) return false;
    row.assetId = assetId;
    return true;
  }, (bucket) => this.buckets.get(bucket)?.upstream, this.tombstones);

  /** `queueCleanup` stands for the rows the SQL store adds to `cleanup_pending` in the same batch. */
  constructor(
    private readonly versionsOf: VersionsOf = () => [],
    private readonly projectExists: (id: string) => Promise<boolean> = async () => true,
    private readonly queueCleanup: (prefix: string) => void = () => {},
  ) {}

  private dropUpstreamRows(names: ReadonlySet<string>): void {
    dropRowsOf(names, this.tombstones.rows, this.imports.rows, this.notices.rows);
  }

  private dropUploads(matching: (upload: UploadSession) => boolean, limit = Infinity): number {
    const dropped = [...this.uploads.values()].filter(matching).sort((a, b) => a.expiresAt - b.expiresAt || cmp(a.id, b.id)).slice(0, limit);
    for (const u of dropped) {
      this.queueCleanup(`compat-staging/${u.id}/`);
      if (u.phase.state === "committing") {
        for (const o of u.phase.owners) {
          this.queueCleanup(`assets/${o.assetId}/`);
          if (u.phase.overwritingAssetId) this.queueCleanup(`assets/${u.phase.overwritingAssetId}/v/${o.versionId}/`);
        }
      }
      this.uploads.delete(u.id);
      this.parts.drop(u.id);
    }
    return dropped.length;
  }

  async findBucket(name: BucketName): Promise<CompatBucket | null> {
    return this.buckets.get(name) ?? null;
  }
  async listBuckets(projectId: string): Promise<CompatBucket[]> {
    return [...this.buckets.values()].filter((b) => b.projectId === projectId).sort((a, b) => cmp(a.name, b.name));
  }
  async updateBucket(projectId: string, name: BucketName, patch: BucketPatch): Promise<BucketUpdate | null> {
    const bucket = this.buckets.get(name);
    if (bucket?.projectId !== projectId) return null;
    const updated = {
      ...bucket, defaultObjectAccess: patch.defaultObjectAccess ?? bucket.defaultObjectAccess,
      upstream: patch.upstream === undefined ? bucket.upstream : patch.upstream,
    };
    this.buckets.set(name, updated);
    return { previous: bucket, bucket: updated };
  }
  async insertBucket(bucket: CompatBucket): Promise<boolean> {
    if (!(await this.projectExists(bucket.projectId))) throw new ProjectGone();
    if (this.buckets.has(bucket.name)) return false;
    if ([...this.buckets.values()].filter((b) => b.projectId === bucket.projectId).length >= BUCKET_QUOTA) throw new BucketQuotaReached();
    this.buckets.set(bucket.name, { ...bucket });
    this.generations.set(bucket.name, generationSeed());
    return true;
  }
  async deleteBucket(projectId: string, name: BucketName, revokedAt: number): Promise<DeleteBucketResult> {
    if (this.buckets.get(name)?.projectId !== projectId) return "absent";
    if ([...this.bindings.values()].some((r) => r.bucket === name)) return "not_empty";
    for (const c of this.credentials.values()) {
      if (c.bucket === name && c.revokedAt === null) this.credentials.set(c.id, { ...c, revokedAt });
    }
    this.accessKeys.revokeBucket(name, revokedAt);
    this.dropUploads((u) => u.bucket === name);
    this.dropUpstreamRows(new Set([name]));
    this.buckets.delete(name);
    this.generations.delete(name);
    return "deleted";
  }
  dropProject(projectId: string): void {
    const names = new Set([...this.buckets.values()].filter((b) => b.projectId === projectId).map((b) => b.name));
    for (const [id, row] of this.bindings) if (names.has(row.bucket)) this.bindings.delete(id);
    this.dropUploads((u) => names.has(u.bucket));
    this.dropUpstreamRows(names);
    this.accessKeys.deleteProject(projectId);
    for (const [id, c] of this.credentials) if (c.projectId === projectId) this.credentials.delete(id);
    for (const name of names) {
      this.buckets.delete(name);
      this.generations.delete(name);
    }
  }

  async findBinding(bucket: BucketName, key: BindingKey): Promise<Binding | null> {
    const row = this.bindings.get(rowKey(bucket, key));
    return row ? toBinding(row) : null;
  }
  async findBindings(bucket: BucketName, keys: BindingKey[]): Promise<Binding[]> {
    return keys.flatMap((key) => {
      const row = this.bindings.get(rowKey(bucket, key));
      return (row && toBinding(row)) ?? [];
    });
  }
  async claim(bucket: BucketName, key: BindingKey, kind: BindingKind, now: number, staleBefore: number): Promise<ClaimResult> {
    const id = rowKey(bucket, key);
    const row = this.bindings.get(id);
    if (!row || (row.assetId === null && row.claimedAt < staleBefore)) {
      const token = newClaimToken();
      this.bindings.set(id, { bucket, key, kind, assetId: null, claimedAt: now, claimToken: token, lease: null });
      return { kind: "claimed", token };
    }
    const binding = toBinding(row);
    return binding ? { kind: "bound", binding } : { kind: "busy" };
  }
  async bind(bucket: BucketName, key: BindingKey, token: ClaimToken, assetId: string): Promise<boolean> {
    const row = this.bindings.get(rowKey(bucket, key));
    if (!row || (row.assetId !== assetId && (row.assetId !== null || row.claimToken !== token))) return false;
    row.assetId = assetId;
    return true;
  }
  async releaseClaim(bucket: BucketName, key: BindingKey, token: ClaimToken): Promise<void> {
    const id = rowKey(bucket, key);
    const row = this.bindings.get(id);
    if (row && row.assetId === null && row.claimToken === token) this.bindings.delete(id);
  }
  async deleteBinding(bucket: BucketName, key: BindingKey, assetId: string): Promise<void> {
    const id = rowKey(bucket, key);
    if (this.bindings.get(id)?.assetId === assetId) this.bindings.delete(id);
  }
  async lease(bucket: BucketName, key: BindingKey, token: LeaseToken, now: number, staleBefore: number): Promise<boolean> {
    const row = this.bindings.get(rowKey(bucket, key));
    if (!row || row.assetId === null || (row.lease !== null && row.lease.at >= staleBefore)) return false;
    row.lease = { token, at: now };
    return true;
  }
  async renewLease(bucket: BucketName, key: BindingKey, token: LeaseToken, now: number): Promise<boolean> {
    const row = this.bindings.get(rowKey(bucket, key));
    if (row?.lease?.token !== token) return false;
    row.lease = { token, at: now };
    return true;
  }
  async renewClaim(bucket: BucketName, key: BindingKey, token: ClaimToken, now: number): Promise<boolean> {
    const row = this.bindings.get(rowKey(bucket, key));
    if (!row || row.assetId !== null || row.claimToken !== token) return false;
    row.claimedAt = now;
    return true;
  }
  async releaseLease(bucket: BucketName, key: BindingKey, token: LeaseToken): Promise<void> {
    const row = this.bindings.get(rowKey(bucket, key));
    if (row?.lease?.token === token) row.lease = null;
  }
  async scanBindings(bucket: BucketName, from: string, until: string | null, limit: number): Promise<Binding[]> {
    return [...this.bindings.values()]
      .filter((r) => r.bucket === bucket && cmp(r.key, from) >= 0 && (until === null || cmp(r.key, until) < 0))
      .sort((a, b) => cmp(a.key, b.key))
      .flatMap((r) => toBinding(r) ?? [])
      .slice(0, limit);
  }

  async records(bucket: BucketName, refs: RecordRef[]): Promise<Map<string, VersionRecord>> {
    const out = new Map<string, VersionRecord>();
    if (!this.buckets.has(bucket)) return out;
    for (const { objectRef, assetId, hashes } of refs) {
      for (const ref of this.inVersionOrder(assetId, objectRef)) this.recordOnce(bucket, ref, assetId);
      const stored = this.hashes.get(objectRef)!;
      if (hashes && !stored.record.hashes) stored.record = { ...stored.record, hashes };
      out.set(objectRef, stored.record);
    }
    return out;
  }

  /**
   * `objectRef` last, after its asset row and every older version of
   * `assetId`, oldest first. An `unsaved` version, as in a publish, is newer
   * than every saved one.
   */
  private inVersionOrder(assetId: string, objectRef: string, unsaved = false): string[] {
    if (objectRef === assetId) return [objectRef];
    const versions = this.versionsOf(assetId).sort((a, b) => a.version - b.version);
    const at = unsaved ? versions.length : versions.findIndex((v) => v.id === objectRef);
    if (at < 0) return [objectRef];
    return [assetId, ...versions.slice(0, at).map((v) => v.id), objectRef];
  }

  private recordOnce(bucket: BucketName, objectRef: string, assetId: string): void {
    if (this.hashes.has(objectRef)) return;
    const generation = (this.generations.get(bucket) ?? 0) + 1;
    this.generations.set(bucket, generation);
    this.hashes.set(objectRef, { assetId, record: { generation, hashes: null } });
  }

  async findCredential(id: CredentialId): Promise<CompatCredential | null> {
    return this.credentials.get(id) ?? null;
  }
  async findCredentialByEmail(clientEmail: string): Promise<CompatCredential | null> {
    return [...this.credentials.values()].find((c) => c.clientEmail === clientEmail) ?? null;
  }
  async insertCredential(credential: CompatCredential): Promise<boolean> {
    if (!isServiceRole(credential.role)) throw new Error(`CHECK constraint failed: role ${credential.role}`);
    const taken = [...this.credentials.values()].some((c) => c.id === credential.id || c.clientEmail === credential.clientEmail);
    if (taken) throw new Error(`credential ${credential.id} already exists`);
    if (this.buckets.get(credential.bucket)?.projectId !== credential.projectId) return false;
    this.credentials.set(credential.id, { ...credential });
    return true;
  }
  async listCredentials(projectId: string): Promise<CompatCredential[]> {
    return [...this.credentials.values()]
      .filter((c) => c.projectId === projectId)
      .sort((a, b) => a.createdAt - b.createdAt || cmp(a.id, b.id));
  }
  async revokeCredential(projectId: string, id: CredentialId, at: number): Promise<boolean> {
    const c = this.credentials.get(id);
    if (!c || c.projectId !== projectId) return false;
    this.credentials.set(id, { ...c, revokedAt: c.revokedAt ?? at });
    return true;
  }

  async createUpload(session: UploadSession, now: number): Promise<boolean> {
    if (this.uploads.has(session.id)) throw new Error(`upload ${session.id} already exists`);
    const open = [...this.uploads.values()].filter((u) => u.bucket === session.bucket && u.credentialId === session.credentialId
      && u.expiresAt > now && (u.phase.state === "open" || u.phase.state === "committing"));
    if (open.length >= OPEN_UPLOADS_PER_CREDENTIAL) return false;
    this.uploads.set(session.id, structuredClone(session));
    return true;
  }
  async findUpload(id: UploadId): Promise<UploadSession | null> {
    const u = this.uploads.get(id);
    return u ? structuredClone(u) : null;
  }
  async updateUpload(id: UploadId, revision: number, phase: UploadPhase, reclaim: string[] = []): Promise<boolean> {
    const u = this.uploads.get(id);
    if (!u || u.revision !== revision) return false;
    this.uploads.set(id, { ...u, revision: revision + 1, phase: structuredClone(phase) });
    reclaim.forEach(this.queueCleanup);
    return true;
  }
  async sweepUploads(now: number, ownedSince: number, limit: number): Promise<number> {
    const isOwned = ({ phase }: UploadSession) => phase.state === "committing" && phase.owner !== null && phase.owner.since >= ownedSince;
    return this.dropUploads((u) => u.expiresAt < now && !isOwned(u), limit);
  }
  async deleteUpload(id: UploadId, revision: number): Promise<boolean> {
    if (this.uploads.get(id)?.revision !== revision) return false;
    this.dropUploads((u) => u.id === id);
    return true;
  }
  async sweepStaleHolds(staleBefore: number): Promise<{ claims: number; leases: number }> {
    let claims = 0;
    let leases = 0;
    for (const [id, row] of this.bindings) {
      if (row.assetId === null && row.claimedAt < staleBefore) {
        this.bindings.delete(id);
        claims++;
      } else if (row.lease !== null && row.lease.at < staleBefore) {
        row.lease = null;
        leases++;
      }
    }
    return { claims, leases };
  }

  /**
   * The compat rows of `publish` (see `SqlAtomicWrites`), synchronously so no
   * other request runs between the check and the writes. Returns the issued
   * generation, or null when the publish no longer holds and nothing changed.
   */
  publish({ upload, hold, record, result }: CompatPublish): number | null {
    const session = this.uploads.get(upload.id);
    const row = this.bindings.get(rowKey(hold.bucket, hold.key));
    if (session?.revision !== upload.revision || !row) return null;
    const holds = hold.kind === "lease"
      ? row.lease?.token === hold.token && row.assetId === hold.assetId
      : row.claimToken === hold.token && row.assetId === null;
    if (!holds) return null;
    if (hold.kind === "claim") row.assetId = hold.assetId;
    for (const ref of this.inVersionOrder(hold.assetId, record.objectRef, true)) {
      if (ref !== record.objectRef) this.recordOnce(hold.bucket, ref, hold.assetId);
    }
    const generation = (this.generations.get(hold.bucket) ?? 0) + 1;
    this.generations.set(hold.bucket, generation);
    this.hashes.set(record.objectRef, { assetId: hold.assetId, record: { generation, hashes: record.hashes } });
    const committed = { state: "committed" as const, result: structuredClone({ ...result, generation }) };
    this.uploads.set(session.id, { ...session, revision: session.revision + 1, phase: committed });
    return generation;
  }

  dropAsset({ id: assetId, filename }: { id: string; filename: string }, now = Date.now()): void {
    for (const [id, row] of this.bindings) {
      if (row.assetId !== assetId) continue;
      this.bindings.delete(id);
      if (!this.buckets.get(row.bucket)?.upstream) continue;
      const original = row.kind === "folder" ? `${row.key}${filename}` : row.key;
      const name = original.split("/").pop()!;
      const content = archiveContentOf(name);
      this.tombstones.bury(row.bucket, { scope: "object", key: original }, now);
      if (content !== null) this.tombstones.bury(row.bucket, { scope: "folder", key: original.slice(0, -name.length) + content }, now);
    }
    for (const [ref, n] of this.notices.rows) if (n.assetId === assetId) this.notices.rows.delete(ref);
    for (const [ref, h] of this.hashes) if (h.assetId === assetId) this.hashes.delete(ref);
  }
}

function rowKey(bucket: string, key: string): string {
  return `${bucket}\0${key}`;
}

function toBinding(row: Row): Binding | null {
  if (row.assetId === null) return null;
  return row.kind === "folder"
    ? { kind: "folder", bucket: row.bucket, key: row.key as Extract<Binding, { kind: "folder" }>["key"], assetId: row.assetId }
    : { kind: "object", bucket: row.bucket, key: row.key as Extract<Binding, { kind: "object" }>["key"], assetId: row.assetId };
}

/** SQLite's default BINARY collation, which orders by UTF-8 bytes, not UTF-16 code units. */
function cmp(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}
