import { HoldLost, type FileStorage } from "../asset/repository";
import { assetPrefix, versionPrefix } from "../asset/usecase/shared";
import { deleteAllR2Objects, SubrequestBudget } from "../cleanup/usecase";
import { digesterOf, type Checksum } from "./checksum";
import { createHasher, base64Of, type Hasher } from "./hash";
import { HOLD_STALE_MS, type ObjectLayer, type ObjectLayerDeps, type UploadCommit } from "./layer";
import type {
  CommitIds, CommitOwner, CompatError, ObjectInfo, PutMeta, Result, StagedPart, UploadId, UploadPhase, UploadSession,
} from "./model";
import { hashesOnceRead, verifiedStream } from "./verified";

const STAGING_DELETE_BUDGET = 20;

export type Committing = Extract<UploadPhase, { state: "committing" }>;
export type Held = Committing & { owner: CommitOwner };

export function ownedAt(phase: UploadPhase, at: number): boolean {
  return phase.state === "committing" && phase.owner !== null && phase.owner.since >= at - HOLD_STALE_MS;
}

export function stagingPrefix(id: UploadId): string {
  return `compat-staging/${id}/`;
}

async function commitIdsOf(id: UploadId, token: string): Promise<CommitIds> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`compat-upload:${id}:${token}`)));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return { assetId: hex.slice(0, 16), versionId: hex.slice(16, 32) };
}

/**
 * Where the owners of `phase` other than `publisher` may have streamed bytes:
 * the asset of a new key, or a version of the overwritten asset. Never the
 * published object's, since every owner writes under ids of its own.
 */
function leftovers({ owners, overwritingAssetId }: Committing, publisher: CommitIds | null): string[] {
  return owners
    .filter((o) => o.assetId !== publisher?.assetId)
    .flatMap((o) => [assetPrefix(o.assetId), ...(overwritingAssetId ? [versionPrefix(overwritingAssetId, o.versionId)] : [])]);
}

function stagedStream(storage: FileStorage, parts: StagedPart[]): ReadableStream<Uint8Array> {
  let next = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          if (next >= parts.length) {
            controller.close();
            return;
          }
          const part = parts[next++];
          const staged = await storage.get(part.key);
          if (!staged) throw new HoldLost();
          reader = (staged.body as ReadableStream<Uint8Array>).getReader();
        }
        const { done, value } = await reader.read();
        if (done) {
          reader = null;
          continue;
        }
        controller.enqueue(value);
        return;
      }
    },
    async cancel(reason) {
      await reader?.cancel(reason);
    },
  }, { highWaterMark: 0 });
}

/** What a commit reads once: the bytes in order, their hashes, and why they were refused, if they were. */
type CommitBody = {
  stream: ReadableStream<Uint8Array>;
  hashes: UploadCommit["hashes"];
  refusal(): CompatError | null;
};

async function hashedWhileRead(stream: ReadableStream<Uint8Array>, size: number, expected: Checksum | null): Promise<CommitBody> {
  const hasher: Hasher = createHasher();
  const checksum = expected && digesterOf(expected.algorithm);
  const verified = await verifiedStream<CompatError>(stream, size, {
    update(bytes) {
      hasher.update(bytes);
      checksum?.update(bytes);
    },
    finish: () => (expected && checksum && base64Of(checksum.digest()) !== expected.value ? { code: "bad_digest" } : null),
  });
  return { ...verified, hashes: hashesOnceRead(hasher) };
}

/** The meta an upload began with, under what the request that finished it asked for. */
function finalMeta(meta: PutMeta, terms: Committing["terms"]): PutMeta {
  return terms ? { ...meta, ifGenerationMatch: terms.ifGenerationMatch, access: terms.access } : meta;
}

const MAX_STORED_PARTS = 10_000;

export interface CommitEngine {
  /** `phase` under a new owner: this request. */
  handedOver(id: UploadId, phase: Omit<Committing, "owner">): Promise<Held>;
  /** Commit a session this request just moved to `held`, which it now stands at. */
  commit(session: UploadSession, held: Held): Promise<Result<ObjectInfo>>;
  /** Commit a session another request left committing. Null when the session moved on in between. */
  takeOver(session: UploadSession, phase: Committing): Promise<Result<ObjectInfo> | null>;
  /** End a session that never committed and drop what it staged. False when it moved on in between or has a live owner. */
  abandon(session: UploadSession): Promise<boolean>;
  /**
   * Delete a chunk or part that its session did not take, now or in a later
   * cleanup run: the session may be gone, and then nothing else names the
   * object. Its other objects stay, since the session may as well be live.
   */
  dropStaged(key: string): Promise<void>;
}

/** Turns a sealed upload session into an object, for either protocol (ADR-019 section 3). */
export function commitEngine(deps: ObjectLayerDeps, layer: ObjectLayer, now: () => number): CommitEngine {
  const { compat, storage } = deps;
  const heldBy = (token: string): CommitOwner => ({ token, since: now() });

  async function handedOver(id: UploadId, phase: Omit<Committing, "owner">): Promise<Held> {
    const token = crypto.randomUUID();
    return { ...phase, owner: heldBy(token), owners: [...phase.owners, await commitIdsOf(id, token)] };
  }

  async function bodyOf({ id, protocol }: UploadSession, held: Held): Promise<CommitBody> {
    const parts = protocol === "s3"
      ? (await compat.parts.list(id, 0, MAX_STORED_PARTS)).map((p) => ({ key: p.stagedKey, size: p.size }))
      : held.parts;
    const stream = stagedStream(storage, parts);
    if (held.hashState === null) return hashedWhileRead(stream, held.size, held.terms?.checksum ?? null);
    return { stream, hashes: createHasher(held.hashState).digest(), refusal: () => null };
  }

  async function commit(session: UploadSession, held: Held): Promise<Result<ObjectInfo>> {
    let revision = session.revision;
    let current: Committing = held;
    const { token } = held.owner;
    const ids = await commitIdsOf(session.id, token);
    const advance = async (next: Committing) => {
      if (!(await compat.updateUpload(session.id, revision, next))) return false;
      revision++;
      current = next;
      return true;
    };
    const release = () => compat.updateUpload(session.id, revision, { ...current, owner: null });
    const fail = async (error: CompatError): Promise<Result<ObjectInfo>> => {
      if (await compat.updateUpload(session.id, revision, { state: "failed", error }, leftovers(current, null))) {
        await dropStaging(session.id);
      }
      return { ok: false, error };
    };
    let body: CommitBody | null = null;
    let put: Result<ObjectInfo>;
    try {
      body = await bodyOf(session, held);
      const handle: UploadCommit = {
        ...ids,
        hashes: body.hashes,
        overwritingAssetId: held.overwritingAssetId,
        ownedSince: held.owner.since,
        overwrite: (assetId) => advance({ ...current, overwritingAssetId: assetId }),
        heartbeat: () => advance({ ...current, owner: heldBy(token) }),
        hold: () => ({ id: session.id, revision }),
        leftovers: () => leftovers(current, ids),
      };
      const { stream, hashes } = body;
      put = await layer.put(session.bucket, session.key, finalMeta(session.meta, held.terms), { stream, size: held.size, hashes }, handle);
    } catch (e) {
      const refused = body?.refusal();
      if (refused) return fail(refused);
      await release().catch(() => false);
      throw e;
    }
    if (put.ok) {
      await dropStaging(session.id);
      return put;
    }
    if (put.error.code === "busy") {
      await release();
      return put;
    }
    return fail(put.error);
  }

  /** Whether nothing that upload `id` staged is left. */
  async function emptyStaging(id: UploadId): Promise<boolean> {
    try {
      return (await deleteAllR2Objects(storage, stagingPrefix(id), new SubrequestBudget(STAGING_DELETE_BUDGET))).done;
    } catch (e) {
      console.error(`compat: staged chunks of upload ${id} left for the sweep:`, e);
      return false;
    }
  }

  async function dropStaging(id: UploadId): Promise<void> {
    if (!(await emptyStaging(id))) await deps.pendingCleanup.add(stagingPrefix(id));
  }

  return {
    handedOver,
    commit,

    async dropStaged(key) {
      try {
        await storage.delete(key);
      } catch (e) {
        console.error(`compat: staged object ${key} left for the cleanup:`, e);
        await deps.pendingCleanup.add(key);
      }
    },

    async takeOver(session, phase) {
      if (ownedAt(phase, now())) return { ok: false, error: { code: "busy" } };
      const next = await handedOver(session.id, phase);
      if (!(await compat.updateUpload(session.id, session.revision, next))) return null;
      return commit({ ...session, revision: session.revision + 1 }, next);
    },

    async abandon({ id, revision, phase }) {
      if (ownedAt(phase, now()) || !(await compat.deleteUpload(id, revision))) return false;
      await emptyStaging(id);
      return true;
    },
  };
}
