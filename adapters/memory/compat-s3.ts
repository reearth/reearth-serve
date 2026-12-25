import type { AccessKey, AccessKeyStore, SealedSecret } from "../../core/compat/access-key";
import type { KeyId } from "../../core/auth/key-ring";
import type { CredentialId } from "../../core/compat/model";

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
