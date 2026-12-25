import type { KeyId, KeyRing, RingKey } from "../auth/key-ring";
import type { ServicePrincipal, ServiceRole } from "../auth/types";
import type { BucketName, CredentialId } from "./model";

/** AES-256-GCM output, nonce first, under the ring key `keyRingId`. */
export type SealedSecret = { keyRingId: KeyId; bytes: Uint8Array<ArrayBuffer> };

/** What a sealed secret is bound to: one opened for another key, project, bucket or role fails. */
export type SecretOwner = { id: CredentialId; projectId: string; bucket: BucketName; role: ServiceRole };

export type AccessKey = SecretOwner & {
  secret: SealedSecret;
  label: string | null;
  createdBy: string;
  createdAt: number;
  revokedAt: number | null;
};

export interface AccessKeyStore {
  find(id: CredentialId): Promise<AccessKey | null>;
  /** Insert only while the key's bucket exists in its project, checked in the same step. False when the bucket is gone. */
  insert(key: AccessKey): Promise<boolean>;
  list(projectId: string): Promise<AccessKey[]>;
  /** Keeps the first revocation time. False when the project has no such key. */
  revoke(projectId: string, id: CredentialId, at: number): Promise<boolean>;
  /** Keys not revoked whose secret is sealed under another ring key than `active`, by id and past `after`. */
  sealedUnderOther(active: KeyId, after: string, limit: number): Promise<AccessKey[]>;
  /** Replace the sealed secret, only while it is still sealed under `from`. */
  reseal(id: CredentialId, from: KeyId, secret: SealedSecret): Promise<boolean>;
}

export interface SecretBox {
  readonly active: KeyId;
  seal(secret: string, owner: SecretOwner): Promise<SealedSecret>;
  /** Null when the ring no longer holds the key it was sealed under, or it is not `owner`'s. */
  open(sealed: SealedSecret, owner: SecretOwner): Promise<string | null>;
}

const NONCE_BYTES = 12;
const SECRET_BYTES = 32;
const LABEL = "serve-compat-secret-v1";
const utf8 = new TextEncoder();

function boundTo({ id, projectId, bucket, role }: SecretOwner): Uint8Array<ArrayBuffer> {
  return utf8.encode(JSON.stringify([LABEL, id, projectId, bucket, role]));
}

async function encryptionKey({ secret }: RingKey): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8.encode(LABEL) },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export function secretBox(ring: KeyRing): SecretBox {
  return {
    active: ring.active.kid,
    async seal(secret, owner) {
      const iv = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
      const sealed = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: boundTo(owner) }, await encryptionKey(ring.active), utf8.encode(secret),
      );
      const bytes = new Uint8Array(NONCE_BYTES + sealed.byteLength);
      bytes.set(iv);
      bytes.set(new Uint8Array(sealed), NONCE_BYTES);
      return { keyRingId: ring.active.kid, bytes };
    },
    async open({ keyRingId, bytes }, owner) {
      const key = [ring.active, ring.inactive].find((k) => k?.kid === keyRingId);
      if (!key) return null;
      try {
        return new TextDecoder().decode(await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.subarray(0, NONCE_BYTES), additionalData: boundTo(owner) },
          await encryptionKey(key), bytes.subarray(NONCE_BYTES),
        ));
      } catch {
        return null;
      }
    },
  };
}

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** 20 characters, as clients expect, and never shaped like an AWS key or a service-account credential id. */
function newAccessKeyId(): CredentialId {
  const random = crypto.getRandomValues(new Uint8Array(15));
  return `SERVE${Array.from(random, (b) => ID_ALPHABET[b & 31]).join("")}` as CredentialId;
}

function newSecret(): string {
  let binary = "";
  for (const b of crypto.getRandomValues(new Uint8Array(SECRET_BYTES))) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type IssueAccessKey = Omit<SecretOwner, "id"> & { label: string | null; createdBy: string; now: number };

export async function issueAccessKey(input: IssueAccessKey, box: SecretBox): Promise<{ key: AccessKey; secretAccessKey: string }> {
  const { now, ...rest } = input;
  const owner = { ...rest, id: newAccessKeyId() };
  const secretAccessKey = newSecret();
  const secret = await box.seal(secretAccessKey, owner);
  return { key: { ...owner, secret, createdAt: now, revokedAt: null }, secretAccessKey };
}

export function accessKeyPrincipal({ id, projectId, bucket, role, revokedAt }: AccessKey): ServicePrincipal {
  return { kind: "service", id, grant: { projectId, bucket, role }, revokedAt };
}

const RESEALED_PER_TICK = 50;

const PAGES_PER_TICK = 10;

/**
 * Moves stored secrets to the ring's active key, so an operator can drop the
 * old one. A secret that no longer opens stays where it is, so a run reads on
 * past it, and begins at a random id: however many there are, they cannot keep
 * the same keys out of reach on every run.
 */
export async function resealAccessKeys(
  keys: AccessKeyStore, box: SecretBox, start: string = newAccessKeyId(),
): Promise<{ resealed: number; unreadable: number }> {
  let resealed = 0;
  let unreadable = 0;
  let after = start;
  let wrapped = false;
  for (let page = 0; page < PAGES_PER_TICK; page++) {
    const found = await keys.sealedUnderOther(box.active, after, RESEALED_PER_TICK);
    for (const key of found) {
      if ((wrapped && key.id > start) || resealed === RESEALED_PER_TICK) return { resealed, unreadable };
      const secret = await box.open(key.secret, key);
      if (secret === null) unreadable++;
      else if (await keys.reseal(key.id, key.secret.keyRingId, await box.seal(secret, key))) resealed++;
    }
    if (found.length === RESEALED_PER_TICK) {
      after = found[found.length - 1].id;
    } else if (wrapped) {
      break;
    } else {
      after = "";
      wrapped = true;
    }
  }
  return { resealed, unreadable };
}

if (import.meta.vitest) {
  const { describe, test, expect } = import.meta.vitest;
  const { parseKeyRing } = await import("../auth/key-ring");
  const secretOf = (n: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
  const ring = (active: string, keys: Record<string, number>) => parseKeyRing("COMPAT_SECRET_KEYS", JSON.stringify({
    active, keys: Object.fromEntries(Object.entries(keys).map(([kid, n]) => [kid, secretOf(n)])),
  }));
  const owner: SecretOwner = { id: "SERVEAAAAAAAAAAAAAAA" as CredentialId, projectId: "p1", bucket: "media" as BucketName, role: "viewer" };

  describe("secretBox", () => {
    test("opens what it sealed, and never seals the same bytes twice", async () => {
      const box = secretBox(ring("a", { a: 1 }));
      const sealed = await box.seal("hush", owner);
      expect(sealed.keyRingId).toBe("a");
      expect(await box.open(sealed, owner)).toBe("hush");
      expect((await box.seal("hush", owner)).bytes).not.toEqual(sealed.bytes);
      expect(new TextDecoder("latin1").decode(sealed.bytes)).not.toContain("hush");
    });

    test.each<[string, Partial<SecretOwner>]>([
      ["access key", { id: "SERVEBBBBBBBBBBBBBBB" as CredentialId }],
      ["project", { projectId: "p2" }],
      ["bucket", { bucket: "other" as BucketName }],
      ["role", { role: "editor" }],
    ])("a secret moved to another %s does not open", async (_, over) => {
      const box = secretBox(ring("a", { a: 1 }));
      expect(await box.open(await box.seal("hush", owner), { ...owner, ...over })).toBeNull();
    });

    test("a changed byte, a dropped ring key, or other bytes under the same key id do not open", async () => {
      const box = secretBox(ring("a", { a: 1 }));
      const sealed = await box.seal("hush", owner);
      const changed = Uint8Array.from(sealed.bytes, (b, i) => (i === sealed.bytes.length - 1 ? b ^ 1 : b));
      expect(await box.open({ ...sealed, bytes: changed }, owner)).toBeNull();
      expect(await secretBox(ring("b", { b: 1 })).open(sealed, owner)).toBeNull();
      expect(await secretBox(ring("a", { a: 2 })).open(sealed, owner)).toBeNull();
    });

    test("a secret sealed before a rotation still opens while the ring lists its key", async () => {
      const sealed = await secretBox(ring("a", { a: 1 })).seal("hush", owner);
      expect(await secretBox(ring("b", { a: 1, b: 2 })).open(sealed, owner)).toBe("hush");
    });
  });

  test("an issued key has a 20-character id and 256 random bits, and stores only the sealed secret", async () => {
    const box = secretBox(ring("a", { a: 1 }));
    const { id: _, ...input } = owner;
    const issued = await Promise.all([1, 2].map(() => issueAccessKey({ ...input, label: "cms", createdBy: "u1", now: 5 }, box)));
    for (const { key, secretAccessKey } of issued) {
      expect(key.id).toMatch(/^SERVE[A-Z2-7]{15}$/);
      expect(secretAccessKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(key).toMatchObject({ projectId: "p1", bucket: "media", role: "viewer", label: "cms", createdBy: "u1", createdAt: 5, revokedAt: null });
      expect(await box.open(key.secret, key)).toBe(secretAccessKey);
      expect(JSON.stringify(key)).not.toContain(secretAccessKey);
    }
    expect(issued[0].secretAccessKey).not.toBe(issued[1].secretAccessKey);
    expect(issued[0].key.id).not.toBe(issued[1].key.id);
  });
}
