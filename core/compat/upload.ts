import type { Deps } from "../types";
import type { ProjectAction } from "../auth/permissions";
import type { ServicePrincipal } from "../auth/types";
import { commitEngine, ownedAt, stagingPrefix, type Held } from "./commit";
import { createHasher, hashingStream, initialHashState, type HashState } from "./hash";
import { authorizeBucket, HOLD_STALE_MS, largestHashed, largestStored, lengthChecked, scopesOf, type ObjectLayer, type ObjectLayerDeps } from "./layer";
import type {
  CompatError, CredentialId, ExactHashes, ObjectInfo, ObjectKey, PutMeta, Result, StagedPart, UploadId, UploadPhase, UploadSession,
} from "./model";
import { QuotaExceeded } from "../usage/quota";

/** As long as GCS keeps a resumable session URI. */
export const UPLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Each queues what it staged, so this stays below what a tick drains, and deletes do not wait behind a growing queue. */
export const SWEEP_SESSIONS_PER_TICK = 80;

/**
 * A commit reads each chunk with one storage request, and a Worker invocation
 * has at most 1,000. It also bounds the session's record, which names each chunk.
 */
export const MAX_CHUNKS = 900;

export type Chunk = { start: number | null; size: number; total: number | null };

export type ChunkDecision =
  | { kind: "stage"; final: boolean; total: number | null }
  | { kind: "commit" }
  | { kind: "ack" }
  | { kind: "reject"; error: CompatError };

export type UploadStatus = { kind: "incomplete"; received: number } | { kind: "committed"; info: ObjectInfo };

export type CancelResult = { kind: "cancelled" } | Extract<UploadStatus, { kind: "committed" }>;

export type DeclaredHashes = { crc32c: number | null; md5: Uint8Array | null };

/** The bytes a chunk may hold, since one request hashes it, and an upload, since one write stores it. */
export type SizeLimits = { chunk: number; upload: number };

type Open = Extract<UploadPhase, { state: "open" }>;
const invalid = (message: string): ChunkDecision => ({ kind: "reject", error: { code: "invalid", message } });

export function applyChunk(session: UploadSession, chunk: Chunk, now: number, largest: SizeLimits): ChunkDecision {
  const { phase } = session;
  if (phase.state === "committed") return { kind: "ack" };
  if (phase.state === "failed") return { kind: "reject", error: phase.error };
  if (now >= session.expiresAt) return { kind: "reject", error: { code: "no_such_upload" } };
  if (phase.state === "committing") return finalizing(phase.size, chunk.total);
  if (chunk.total !== null && phase.total !== null && chunk.total !== phase.total) {
    return invalid(`The upload's total is ${phase.total} bytes, not ${chunk.total}.`);
  }
  const total = chunk.total ?? phase.total;
  if ((total ?? 0) > largest.upload) return { kind: "reject", error: { code: "too_large" } };
  if (chunk.start === null) return finalizing(phase.received, total);
  const end = chunk.start + chunk.size;
  if (total !== null && end > total) return invalid(`The chunk ends at byte ${end}, past the total of ${total} bytes.`);
  if (chunk.start < phase.received && end <= phase.received) return { kind: "ack" };
  if (chunk.start !== phase.received) {
    return invalid(`The chunk starts at byte ${chunk.start}, but the upload holds ${phase.received} bytes.`);
  }
  if (chunk.size > largest.chunk || end > largest.upload) return { kind: "reject", error: { code: "too_large" } };
  if (phase.parts.length >= MAX_CHUNKS) return invalid(`An upload holds at most ${MAX_CHUNKS} chunks. Use a larger chunk size.`);
  return { kind: "stage", final: end === total, total };
}

function finalizing(received: number, total: number | null): ChunkDecision {
  if (total === received) return { kind: "commit" };
  return invalid(total === null
    ? `The upload holds ${received} bytes, but the request declares no total.`
    : `The upload holds ${received} bytes, not ${total}.`);
}

function stagingKey(id: UploadId, start: number): string {
  return `${stagingPrefix(id)}${String(start).padStart(16, "0")}-${crypto.randomUUID()}`;
}

function declaredMismatch(declared: DeclaredHashes, actual: ExactHashes): string | null {
  if (declared.crc32c !== null && declared.crc32c !== actual.crc32c) return "Provided CRC32C does not match the uploaded data.";
  if (declared.md5 && declared.md5.some((b, i) => b !== actual.md5[i])) return "Provided MD5 hash does not match the uploaded data.";
  return null;
}

const fail = (error: CompatError): { ok: false; error: CompatError } => ({ ok: false, error });

const committed = (info: ObjectInfo): Result<UploadStatus> => ({ ok: true, value: { kind: "committed", info } });

export interface ResumableUploads {
  begin(bucket: string, key: ObjectKey, meta: PutMeta): Promise<Result<UploadId>>;
  append(id: string, bucket: string, chunk: Chunk, body: ReadableStream<Uint8Array> | null, declared: DeclaredHashes): Promise<Result<UploadStatus>>;
  status(id: string, bucket: string): Promise<Result<UploadStatus>>;
  cancel(id: string, bucket: string): Promise<Result<CancelResult>>;
}

export function resumableUploads(
  deps: ObjectLayerDeps, service: ServicePrincipal, layer: ObjectLayer, now: () => number = Date.now,
): ResumableUploads {
  const { compat, storage } = deps;
  const engine = commitEngine(deps, layer, now);

  async function sessionFor(id: string, bucket: string, action: ProjectAction): Promise<Result<{ session: UploadSession; scopes: string[] }>> {
    const auth = await authorizeBucket(deps, service, bucket, action);
    if (!auth.ok) return auth;
    const session = await compat.findUpload(id as UploadId);
    if (session?.protocol !== "gcs" || session.bucket !== bucket || session.credentialId !== service.id) return fail({ code: "no_such_upload" });
    return { ok: true, value: { session, scopes: scopesOf(auth.value.project) } };
  }

  async function settled(id: UploadId): Promise<Result<UploadStatus>> {
    const session = await compat.findUpload(id);
    if (!session) return fail({ code: "no_such_upload" });
    if (session.phase.state === "committing") return fail({ code: "busy" });
    return answer(session);
  }

  function answer({ phase }: UploadSession): Result<UploadStatus> {
    switch (phase.state) {
      case "open": return { ok: true, value: { kind: "incomplete", received: phase.received } };
      case "committing": return { ok: true, value: { kind: "incomplete", received: phase.size } };
      case "committed": return committed(phase.result);
      case "failed": return fail(phase.error);
    }
  }

  async function finish(result: Promise<Result<ObjectInfo> | null>, id: UploadId): Promise<Result<UploadStatus>> {
    const done = await result;
    if (!done) return settled(id);
    return done.ok ? committed(done.value) : done;
  }

  function sealed(id: UploadId, received: number, hashState: HashState, parts: StagedPart[]): Promise<Held> {
    return engine.handedOver(id, { state: "committing", size: received, hashState, parts, owners: [], overwritingAssetId: null });
  }

  async function stage(
    session: UploadSession, open: Open, start: number, size: number, body: ReadableStream<Uint8Array> | null,
    decision: Extract<ChunkDecision, { kind: "stage" }>, declared: DeclaredHashes,
  ): Promise<Result<UploadStatus>> {
    const key = stagingKey(session.id, start);
    const counted = lengthChecked(body ?? new Blob([]).stream(), size);
    const hashed = hashingStream(counted.stream, open.hashState);
    try {
      await storage.put(key, hashed.stream, "application/octet-stream", size);
    } catch (e) {
      // The object may be there all the same, as when the store's answer was lost.
      await engine.dropStaged(key);
      if (counted.lengthMismatched()) return fail({ code: "invalid", message: "The chunk does not match its Content-Range." });
      throw e;
    }
    const hashState = await hashed.state();
    const received = start + size;
    const parts = [...open.parts, { key, size }];
    const mismatch = decision.final ? declaredMismatch(declared, createHasher(hashState).digest()) : null;
    const next: Held | Open = decision.final
      ? await sealed(session.id, received, hashState, parts)
      : { state: "open", received, total: decision.total, hashState, parts };
    const taken = async () => {
      try {
        return await compat.updateUpload(session.id, session.revision, next);
      } catch (e) {
        if (e instanceof QuotaExceeded) await engine.dropStaged(key);
        throw e;
      }
    };
    if (mismatch || !(await taken())) {
      await engine.dropStaged(key);
      return mismatch ? fail({ code: "invalid", message: mismatch }) : settled(session.id);
    }
    if (next.state === "committing") return finish(engine.commit({ ...session, revision: session.revision + 1 }, next), session.id);
    return { ok: true, value: { kind: "incomplete", received } };
  }

  /** Checks the quota. An answer when another request moved the session, and with it the counter, first. */
  async function admitted({ id, revision }: UploadSession, scopes: string[], size: number): Promise<Result<UploadStatus> | null> {
    try {
      await deps.storageUsage.admit(scopes, size, id);
      return null;
    } catch (e) {
      if ((await compat.findUpload(id))?.revision === revision) throw e;
      return settled(id);
    }
  }

  async function seal(session: UploadSession, scopes: string[], open: Open, declared: DeclaredHashes): Promise<Result<UploadStatus>> {
    const mismatch = declaredMismatch(declared, createHasher(open.hashState).digest());
    if (mismatch) return fail({ code: "invalid", message: mismatch });
    const moved = await admitted(session, scopes, open.received);
    if (moved) return moved;
    const next = await sealed(session.id, open.received, open.hashState, open.parts);
    if (!(await compat.updateUpload(session.id, session.revision, next))) return settled(session.id);
    return finish(engine.commit({ ...session, revision: session.revision + 1 }, next), session.id);
  }

  return {
    async begin(raw, key, meta) {
      const auth = await authorizeBucket(deps, service, raw, "create_asset");
      if (!auth.ok) return auth;
      if (meta.access !== null || auth.value.bucket.mount !== null) {
        const admitted = await layer.admitsOverwrite(raw, key, meta);
        if (!admitted.ok) return admitted;
      }
      await deps.storageUsage.admit(scopesOf(auth.value.project), 1);
      const session: UploadSession = {
        id: crypto.randomUUID().replaceAll("-", "") as UploadId,
        protocol: "gcs",
        bucket: auth.value.bucket.name,
        key,
        credentialId: service.id as CredentialId,
        meta,
        expiresAt: now() + UPLOAD_TTL_MS,
        revision: 0,
        phase: { state: "open", received: 0, total: null, hashState: initialHashState, parts: [] },
      };
      return await compat.createUpload(session, now(), scopesOf(auth.value.project)) ? { ok: true, value: session.id } : fail({ code: "too_many_uploads" });
    },

    async append(id, bucket, chunk, body, declared) {
      const found = await sessionFor(id, bucket, "create_asset");
      if (!found.ok) {
        await body?.cancel();
        return found;
      }
      const { session, scopes } = found.value;
      const { phase } = session;
      const decision = applyChunk(session, chunk, now(), { chunk: largestHashed(deps), upload: largestStored(deps) });
      if (decision.kind === "stage" && phase.state === "open" && chunk.start !== null) {
        let moved: Result<UploadStatus> | null;
        try {
          moved = await admitted(session, scopes, chunk.start + chunk.size);
        } catch (e) {
          await body?.cancel();
          throw e;
        }
        if (moved) {
          await body?.cancel();
          return moved;
        }
        return stage(session, phase, chunk.start, chunk.size, body, decision, declared);
      }
      await body?.cancel();
      switch (decision.kind) {
        case "reject": return fail(decision.error);
        case "commit":
          if (phase.state === "open") return seal(session, scopes, phase, declared);
          if (phase.state === "committing") {
            if (ownedAt(phase, now())) return fail({ code: "busy" });
            return await admitted(session, scopes, phase.size) ?? finish(engine.takeOver(session, phase), session.id);
          }
          return answer(session);
        default: return answer(session);
      }
    },

    async status(id, bucket) {
      const found = await sessionFor(id, bucket, "read_asset");
      return found.ok ? answer(found.value.session) : found;
    },

    async cancel(id, bucket) {
      const found = await sessionFor(id, bucket, "create_asset");
      if (!found.ok) return found;
      const { session } = found.value;
      const { phase } = session;
      if (phase.state === "committed") return { ok: true, value: { kind: "committed", info: phase.result } };
      if (!(await engine.abandon(session))) return fail({ code: "busy" });
      return { ok: true, value: { kind: "cancelled" } };
    },
  };
}

export async function sweepUploads(deps: Pick<Deps, "compat">, now: number) {
  const sessions = await deps.compat.sweepUploads(now, now - HOLD_STALE_MS, SWEEP_SESSIONS_PER_TICK);
  const holds = await deps.compat.sweepStaleHolds(now - HOLD_STALE_MS);
  return { sessions, ...holds };
}
