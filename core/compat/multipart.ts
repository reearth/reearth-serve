import type { ServicePrincipal } from "../auth/types";
import { base64Of, createHasher, fromBase64, hexOf, initialHashState } from "./hash";
import { digesterOf, type Checksum } from "./checksum";
import { commitEngine, ownedAt, stagingPrefix } from "./commit";
import { openSource, type Admission, type ObjectName, type SourceRange } from "./copy";
import { authorizeBucket, hashable, largestHashed, scopesOf, type ObjectLayer, type ObjectLayerDeps } from "./layer";
import type {
  CompatError, CredentialId, ExactHashes, ObjectInfo, ObjectKey, PutMeta, Result, UploadId, UploadSession,
} from "./model";
import type { PartWrite, UploadPart } from "./parts";
import { UPLOAD_TTL_MS } from "./upload";
import { hashesOnceRead, verifiedStream } from "./verified";
import { QuotaExceeded } from "../usage/quota";

export const MAX_PART_NUMBER = 10_000;

/**
 * A commit reads each part with one storage request, and a Worker invocation
 * has at most 1,000, so an upload holds fewer parts than S3 allows.
 */
export const MAX_PARTS = 900;

export type PartBody = {
  stream: ReadableStream<Uint8Array>;
  size: number;
  /** Read once the stream has ended. */
  hashes: ExactHashes;
  checksum(): Checksum | null;
  restrictedSource?: boolean;
};

export type CompletedPart = { partNumber: number; md5: string; checksum: Checksum | null };

export type WholeChecksum =
  | { kind: "object"; checksum: Checksum }
  /** The digest of the parts' digests, for `parts` parts. */
  | { kind: "composite"; checksum: Checksum; parts: number };

export type Completion = {
  /** Ascending by part number, and not empty. */
  parts: CompletedPart[];
  size: number | null;
  checksum: WholeChecksum | null;
  /** The generation the key is held to. Asked only by the request that seals the upload, so a repeated one is not. */
  condition(): Promise<Result<number | null>>;
};

export type PartListing = { parts: UploadPart[]; more: boolean };

export interface MultipartUploads {
  create(bucket: string, key: ObjectKey, meta: PutMeta): Promise<Result<UploadId>>;
  /** Throws what `body.stream` throws, with nothing stored. */
  putPart(target: UploadTarget, partNumber: number, body: PartBody): Promise<Result<UploadPart>>;
  copyPart(
    target: UploadTarget, partNumber: number, source: ObjectName, admits: Admission, range: SourceRange | null,
  ): Promise<Result<UploadPart>>;
  listParts(target: UploadTarget, after: number, limit: number): Promise<Result<PartListing>>;
  complete(target: UploadTarget, completion: Completion): Promise<Result<ObjectInfo>>;
  abort(target: UploadTarget): Promise<Result<void>>;
}

export type UploadTarget = ObjectName & { uploadId: string };

const fail = (error: CompatError): { ok: false; error: CompatError } => ({ ok: false, error });

const GONE: CompatError = { code: "no_such_upload" };

export function compositeOf(parts: Checksum[]): string | null {
  const [first] = parts;
  if (!first || parts.some((p) => p.algorithm !== first.algorithm)) return null;
  const digester = digesterOf(first.algorithm);
  for (const { value } of parts) digester.update(fromBase64(value));
  return base64Of(digester.digest());
}

function compositeAgrees({ checksum, parts: count }: Extract<WholeChecksum, { kind: "composite" }>, parts: UploadPart[]): boolean {
  const own = parts.flatMap((p) => p.checksum ?? []);
  return own.length === parts.length && count === parts.length
    && own[0].algorithm === checksum.algorithm && compositeOf(own) === checksum.value;
}

function listedParts(stored: UploadPart[], listed: CompletedPart[]): UploadPart[] | null {
  const byNumber = new Map(stored.map((p) => [p.partNumber, p]));
  const parts = listed.flatMap(({ partNumber, md5, checksum }) => {
    const part = byNumber.get(partNumber);
    if (!part || hexOf(part.md5) !== md5) return [];
    const agrees = !checksum || (part.checksum?.algorithm === checksum.algorithm && part.checksum.value === checksum.value);
    return agrees ? [part] : [];
  });
  return parts.length === listed.length ? parts : null;
}

/** S3 multipart uploads: parts in any order, then one commit (ADR-019 section 3). */
export function multipartUploads(
  deps: ObjectLayerDeps, service: ServicePrincipal, layer: ObjectLayer, now: () => number = Date.now,
): MultipartUploads {
  const { compat, storage } = deps;
  const engine = commitEngine(deps, layer, now);

  /** Another credential's upload, or a session of the other protocol, is one that does not exist. */
  async function sessionFor({ bucket, key, uploadId }: UploadTarget): Promise<Result<{ session: UploadSession; scopes: string[] }>> {
    const auth = await authorizeBucket(deps, service, bucket, "create_asset");
    if (!auth.ok) return auth;
    const session = await compat.findUpload(uploadId as UploadId);
    const own = session?.protocol === "s3" && session.credentialId === service.id && session.bucket === bucket && session.key === key;
    return own ? { ok: true, value: { session, scopes: scopesOf(auth.value.project) } } : fail(GONE);
  }

  async function openSession(target: UploadTarget): ReturnType<typeof sessionFor> {
    const found = await sessionFor(target);
    if (!found.ok) return found;
    const { phase, expiresAt } = found.value.session;
    return phase.state === "open" && now() < expiresAt ? found : fail(GONE);
  }

  /**
   * What the upload stores with this part, or null when that is too much. Asked before the part is read.
   * The write that stores it asks again, since parts arrive at once.
   */
  async function storedWith(id: UploadId, partNumber: number, size: number): Promise<number | null> {
    if (!hashable(deps, size)) return null;
    const stored = size + await compat.parts.bytesBeside(id, partNumber);
    return hashable(deps, stored) ? stored : null;
  }

  async function store({ session: { id }, scopes }: { session: UploadSession; scopes: string[] }, partNumber: number, body: PartBody, stored: number): Promise<Result<UploadPart>> {
    // The answer to a part without room: that its upload has ended, when it has since, or the refusal.
    const refused = async (e: unknown): Promise<Result<never>> => {
      if (e instanceof QuotaExceeded && (await compat.findUpload(id))?.phase.state !== "open") return fail(GONE);
      throw e;
    };
    try {
      await deps.storageUsage.admit(scopes, stored, id);
    } catch (e) {
      await body.stream.cancel().catch(() => undefined);
      return refused(e);
    }
    const stagedKey = `${stagingPrefix(id)}${String(partNumber).padStart(5, "0")}-${crypto.randomUUID()}`;
    try {
      await storage.put(stagedKey, body.stream, "application/octet-stream", body.size);
    } catch (e) {
      // The object may be there all the same, as when the store's answer was lost.
      await engine.dropStaged(stagedKey);
      throw e;
    }
    const part: UploadPart = {
      partNumber, stagedKey, size: body.size, md5: body.hashes.md5, checksum: body.checksum(),
      restrictedSource: body.restrictedSource ?? false, uploadedAt: now(),
    };
    let written: PartWrite;
    try {
      written = await compat.parts.put(id, part, now(), { parts: MAX_PARTS, bytes: largestHashed(deps) });
    } catch (e) {
      if (e instanceof QuotaExceeded) await engine.dropStaged(stagedKey);
      return refused(e);
    }
    if (written.kind === "stored") {
      if (written.replaced) await storage.delete(written.replaced);
      return { ok: true, value: part };
    }
    await engine.dropStaged(stagedKey);
    switch (written.kind) {
      case "closed": return fail(GONE);
      case "too_large": return fail({ code: "too_large" });
      case "full": return fail({ code: "invalid", message: `An upload holds at most ${MAX_PARTS} parts. Use a larger part size.` });
    }
  }

  async function outcomeOf(id: UploadId): Promise<Result<ObjectInfo>> {
    const session = await compat.findUpload(id);
    switch (session?.phase.state) {
      case "committed": return { ok: true, value: session.phase.result };
      case "failed": return fail(session.phase.error);
      case "committing": return fail({ code: "busy" });
      case "open": return fail({ code: "invalid_part" });
      case undefined: return fail(GONE);
    }
  }

  /** Checks the quota for a commit. An answer when another request moved the session, and with it the counter, first. */
  async function admitCommit({ id, revision }: UploadSession, scopes: string[], size: number): Promise<Result<ObjectInfo> | null> {
    try {
      await deps.storageUsage.admit(scopes, size, id);
      return null;
    } catch (e) {
      if ((await compat.findUpload(id))?.revision === revision) throw e;
      return outcomeOf(id);
    }
  }

  return {
    async create(raw, key, meta) {
      const auth = await authorizeBucket(deps, service, raw, "create_asset");
      if (!auth.ok) return auth;
      if (meta.access !== null || auth.value.bucket.mount !== null) {
        const admitted = await layer.admitsOverwrite(raw, key, meta);
        if (!admitted.ok) return admitted;
      }
      await deps.storageUsage.admit(scopesOf(auth.value.project), 1);
      const id = crypto.randomUUID().replaceAll("-", "") as UploadId;
      const created = await compat.createUpload({
        id, protocol: "s3", bucket: auth.value.bucket.name, key, credentialId: service.id as CredentialId, meta,
        expiresAt: now() + UPLOAD_TTL_MS, revision: 0,
        phase: { state: "open", received: 0, total: null, hashState: initialHashState, parts: [] },
      }, now(), scopesOf(auth.value.project));
      return created ? { ok: true, value: id } : fail({ code: "too_many_uploads" });
    },

    async putPart(target, partNumber, body) {
      const found = await openSession(target);
      const stored = found.ok ? await storedWith(found.value.session.id, partNumber, body.size) : null;
      if (found.ok && stored !== null) return store(found.value, partNumber, body, stored);
      await body.stream.cancel().catch(() => undefined);
      return found.ok ? fail({ code: "too_large" }) : found;
    },

    async copyPart(target, partNumber, source, admits, range) {
      const found = await openSession(target);
      if (!found.ok) return found;
      const opened = await openSource(layer, source, admits, range);
      if (!opened.ok) return opened;
      const { body: { stream, size }, public: readable } = opened.value;
      const stored = await storedWith(found.value.session.id, partNumber, size);
      if (stored === null) {
        await stream.cancel().catch(() => undefined);
        return fail({ code: "too_large" });
      }
      const hasher = createHasher();
      let seen = 0;
      const whole = await verifiedStream(stream, size, {
        update(bytes) {
          seen += bytes.length;
          hasher.update(bytes);
        },
        finish: () => (seen === size ? null : "short"),
      });
      return store(found.value, partNumber, {
        stream: whole.stream, size, hashes: hashesOnceRead(hasher), checksum: () => null, restrictedSource: !readable,
      }, stored);
    },

    async listParts(target, after, limit) {
      const found = await openSession(target);
      if (!found.ok) return found;
      const parts = await compat.parts.list(found.value.session.id, after, limit + 1);
      return { ok: true, value: { parts: parts.slice(0, limit), more: parts.length > limit } };
    },

    async complete(target, completion) {
      const found = await sessionFor(target);
      if (!found.ok) return found;
      const { session, scopes } = found.value;
      const { id, phase, meta, revision } = session;
      if (phase.state === "committing") {
        if (ownedAt(phase, now())) return fail({ code: "busy" });
        return await admitCommit(session, scopes, phase.size) ?? await engine.takeOver(session, phase) ?? outcomeOf(id);
      }
      if (phase.state !== "open") return outcomeOf(id);
      if (now() >= session.expiresAt) return fail(GONE);
      const parts = listedParts(await compat.parts.list(id, 0, MAX_PARTS), completion.parts);
      if (!parts) return fail({ code: "invalid_part" });
      const size = parts.reduce((sum, p) => sum + p.size, 0);
      if (completion.size !== null && completion.size !== size) {
        return fail({ code: "invalid", message: `The listed parts hold ${size} bytes, not ${completion.size}.` });
      }
      if (!hashable(deps, size)) return fail({ code: "too_large" });
      const { checksum } = completion;
      if (checksum?.kind === "composite" && !compositeAgrees(checksum, parts)) return fail({ code: "bad_digest" });
      const condition = await completion.condition();
      if (!condition.ok) return condition;
      // The write decides, but only after it has copied every part.
      const settled = await admitCommit(session, scopes, size);
      if (settled) return settled;
      const held = await engine.handedOver(id, {
        state: "committing", size, hashState: null, parts: [], owners: [], overwritingAssetId: null,
        terms: {
          ifGenerationMatch: condition.value,
          access: meta.access ?? (parts.some((p) => p.restrictedSource) ? "restricted" : null),
          checksum: checksum?.kind === "object" ? checksum.checksum : null,
        },
      });
      const sealed = await compat.parts.seal(id, revision, held, parts.map((p) => p.stagedKey));
      return sealed ? engine.commit({ ...session, revision: revision + 1 }, held) : outcomeOf(id);
    },

    async abort(target) {
      const found = await sessionFor(target);
      if (!found.ok) return found;
      const { session } = found.value;
      const { state } = session.phase;
      if (state === "committed") return fail(GONE);
      return await engine.abandon(session) ? { ok: true, value: undefined } : fail({ code: "busy" });
    },
  };
}
