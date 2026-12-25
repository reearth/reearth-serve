import type { AccessKey, AccessKeyStore, SealedSecret } from "../../core/compat/access-key";
import type { KeyId } from "../../core/auth/key-ring";
import type { CredentialId, UploadId, UploadSession } from "../../core/compat/model";
import type { PartLimits, PartWrite, Sealed, UploadPart, UploadPartStore } from "../../core/compat/parts";

export class MemoryAccessKeyStore implements AccessKeyStore {
  readonly keys = new Map<string, AccessKey>();

  constructor(private readonly projectOf: (bucket: string) => string | undefined) {}

  async find(id: CredentialId): Promise<AccessKey | null> {
    return this.keys.get(id) ?? null;
  }
  async insert(key: AccessKey): Promise<boolean> {
    if (this.projectOf(key.bucket) !== key.projectId) return false;
    if (this.keys.has(key.id)) throw new Error(`access key ${key.id} already exists`);
    this.keys.set(key.id, { ...key });
    return true;
  }
  async list(projectId: string): Promise<AccessKey[]> {
    return [...this.keys.values()].filter((k) => k.projectId === projectId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  }
  async revoke(projectId: string, id: CredentialId, at: number): Promise<boolean> {
    const key = this.keys.get(id);
    if (key?.projectId !== projectId) return false;
    this.keys.set(id, { ...key, revokedAt: key.revokedAt ?? at });
    return true;
  }
  async sealedUnderOther(active: KeyId, after: string, limit: number): Promise<AccessKey[]> {
    return [...this.keys.values()].filter((k) => k.revokedAt === null && k.secret.keyRingId !== active && k.id > after)
      .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit);
  }
  async reseal(id: CredentialId, from: KeyId, secret: SealedSecret): Promise<boolean> {
    const key = this.keys.get(id);
    if (key?.secret.keyRingId !== from) return false;
    this.keys.set(id, { ...key, secret });
    return true;
  }

  revokeBucket(bucket: string, at: number): void {
    for (const k of this.keys.values()) if (k.bucket === bucket && k.revokedAt === null) this.keys.set(k.id, { ...k, revokedAt: at });
  }
  deleteProject(projectId: string): void {
    for (const [id, k] of this.keys) if (k.projectId === projectId) this.keys.delete(id);
  }
}

export class MemoryUploadPartStore implements UploadPartStore {
  private readonly parts = new Map<string, Map<number, UploadPart>>();

  constructor(private readonly uploads: Map<string, UploadSession>) {}

  async put(id: UploadId, part: UploadPart, now: number, atMost: PartLimits): Promise<PartWrite> {
    const session = this.uploads.get(id);
    if (session?.protocol !== "s3" || session.phase.state !== "open" || session.expiresAt <= now) return { kind: "closed" };
    const parts = this.parts.get(id) ?? new Map<number, UploadPart>();
    const before = parts.get(part.partNumber);
    if (!before && parts.size >= atMost.parts) return { kind: "full" };
    if (part.size + this.beside(id, part.partNumber) > atMost.bytes) return { kind: "too_large" };
    parts.set(part.partNumber, { ...part });
    this.parts.set(id, parts);
    return { kind: "stored", replaced: before?.stagedKey ?? null };
  }
  async bytesBeside(id: UploadId, partNumber: number): Promise<number> {
    return this.beside(id, partNumber);
  }
  private beside(id: UploadId, partNumber: number): number {
    return [...(this.parts.get(id)?.values() ?? [])].reduce((sum, p) => sum + (p.partNumber === partNumber ? 0 : p.size), 0);
  }
  async list(id: UploadId, after: number, limit: number): Promise<UploadPart[]> {
    return [...(this.parts.get(id)?.values() ?? [])]
      .filter((p) => p.partNumber > after).sort((a, b) => a.partNumber - b.partNumber).slice(0, limit);
  }
  async seal(id: UploadId, revision: number, phase: Sealed, stagedKeys: string[]): Promise<boolean> {
    const session = this.uploads.get(id);
    const parts = this.parts.get(id) ?? new Map<number, UploadPart>();
    const wanted = new Set(stagedKeys);
    const held = [...parts.values()].filter((p) => wanted.has(p.stagedKey));
    if (session?.revision !== revision || session.phase.state !== "open" || held.length !== stagedKeys.length) return false;
    this.uploads.set(id, { ...session, revision: revision + 1, phase: structuredClone(phase) });
    for (const p of parts.values()) if (!wanted.has(p.stagedKey)) parts.delete(p.partNumber);
    return true;
  }

  drop(id: string): void {
    this.parts.delete(id);
  }
}
