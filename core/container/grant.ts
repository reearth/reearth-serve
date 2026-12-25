import { z } from "zod";
import { bytesToBase64Url, decodeCanonicalBase64Url } from "../access/token";
import { assetRoot, versionRoot } from "../asset/usecase/shared";
import type { Job, JobType } from "../job/model";
import { THUMBNAIL_SIZES, thumbnailFilename } from "../thumbnail/sizes";
import type { ArchiveExtractorParams, IntegrityVerifierParams, ThumbnailGeneratorParams } from "./port";

/** Launchers stop a job's container after 24 hours. The hour on top covers a slow start and that check. */
const JOB_SECONDS = 25 * 60 * 60;
/** Longer than any time limit a launcher gives a thumbnail run. */
export const THUMBNAIL_GRANT_SECONDS = 30 * 60;

/** A container that was taken over can test guesses of the secret against its own grant. */
export const MIN_GRANT_SECRET_LENGTH = 32;

/** An ID becomes part of a key prefix and of a callback path, so it holds no separator. */
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const run = {
  assetId: id,
  versionId: id.optional(),
  /** The one object the run may read outside the prefixes it writes. */
  sourceKey: z.string().min(1).max(1024),
  /** Unix seconds. */
  expiresAt: z.int().positive(),
};
const runGrantSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("extract"), jobId: id, ...run }),
  z.strictObject({ kind: z.literal("verify"), jobId: id, ...run }),
  z.strictObject({ kind: z.literal("thumbnail"), ...run }),
]);

/** What one container run may do, and until when. */
export type RunGrant = z.infer<typeof runGrantSchema>;

export function extractionGrant(params: ArchiveExtractorParams, nowMs: number): RunGrant {
  const { jobId, assetId, versionId, archiveKey } = params;
  return { kind: "extract", jobId, assetId, versionId, sourceKey: archiveKey, expiresAt: Math.floor(nowMs / 1000) + JOB_SECONDS };
}

export function verificationGrant({ jobId, assetId, objectKey }: IntegrityVerifierParams, nowMs: number): RunGrant {
  return { kind: "verify", jobId, assetId, sourceKey: objectKey, expiresAt: Math.floor(nowMs / 1000) + JOB_SECONDS };
}

export function thumbnailGrant(params: ThumbnailGeneratorParams, nowMs: number): RunGrant {
  const { assetId, versionId, sourceKey } = params;
  return { kind: "thumbnail", assetId, versionId, sourceKey, expiresAt: Math.floor(nowMs / 1000) + THUMBNAIL_GRANT_SECONDS };
}

const LIFETIME_SECONDS: Record<RunGrant["kind"], number> = {
  extract: JOB_SECONDS,
  verify: JOB_SECONDS,
  thumbnail: THUMBNAIL_GRANT_SECONDS,
};

/** When the grant was made, in Unix seconds. A later run of the same job has a later start. */
export function startOf(grant: RunGrant): number {
  return grant.expiresAt - LIFETIME_SECONDS[grant.kind];
}

export type ObjectAction = "read" | "write" | "delete";

const outputRoot = ({ assetId, versionId }: RunGrant) => (versionId ? versionRoot(assetId, versionId) : assetRoot(assetId));

/** The key prefixes a run may read, write and delete under. */
export function grantFolders(grant: RunGrant): string[] {
  return grant.kind === "extract" ? ["files", "_archive"].map((folder) => `${outputRoot(grant)}/${folder}/`) : [];
}

/** The only rule for which objects a run may touch. `key` must hold no dot segment. */
export function grantAllows(grant: RunGrant, action: ObjectAction, key: string): boolean {
  if (action === "read" && key === grant.sourceKey) return true;
  switch (grant.kind) {
    case "extract":
      return grantFolders(grant).some((folder) => key.startsWith(folder) && key.length > folder.length);
    case "verify":
      return false;
    case "thumbnail":
      return action === "write" && THUMBNAIL_SIZES.some((size) => key === `${outputRoot(grant)}/_thumbs/${thumbnailFilename(size)}`);
  }
}

const JOB_TYPES: Record<RunGrant["kind"], readonly JobType[]> = {
  extract: ["archive-extraction"],
  verify: ["integrity-verification", "integrity-backfill"],
  thumbnail: [],
};

/**
 * Whether `job` is the one the grant was made for. The type counts, because a
 * report on a verification sets the hash that later uploads are matched with,
 * and an extraction must have no say in that.
 */
export function grantCoversJob(grant: RunGrant, job: Job): boolean {
  return (
    grant.kind !== "thumbnail" &&
    job.id === grant.jobId &&
    job.assetId === grant.assetId &&
    JOB_TYPES[grant.kind].includes(job.type)
  );
}

/**
 * The grant in `token` when it is signed with `secret` and covers this callback:
 * the status of its own job, or, for an extraction, whether its asset exists.
 */
export async function grantForCallback(
  { secret, jobs }: { secret: string; jobs: { find(id: string): Promise<Job | null> } },
  token: string,
  method: string,
  path: string,
): Promise<RunGrant | null> {
  const grant = await new RunGrantCodec(secret).verifyBearer(token, Date.now());
  if (!grant || grant.kind === "thumbnail") return null;
  if (method === "GET") return grant.kind === "extract" && path === `/api/internal/assets/${grant.assetId}/exists` ? grant : null;
  if (method !== "POST" || path !== `/api/internal/jobs/${grant.jobId}/status`) return null;
  const job = await jobs.find(grant.jobId);
  // The route says that the job is gone.
  return !job || grantCoversJob(grant, job) ? grant : null;
}

export type S3KeyPair = { accessKeyId: string; secretAccessKey: string };

const PREFIX = "rg1.";
const MAC_BYTES = 32;
const utf8 = new TextEncoder();

/**
 * Signs run grants. A grant travels as a bearer token for callbacks, or as an
 * S3 key pair whose key ID holds the grant and whose secret is computed from it.
 *
 * The two forms have separate keys, both derived from the shared secret: a run
 * that is taken over learns neither the secret nor how to sign another grant.
 */
export class RunGrantCodec {
  readonly #secret: string;
  readonly #keys = new Map<string, Promise<CryptoKey>>();

  constructor(secret: string) {
    this.#secret = secret;
  }

  async bearer(grant: RunGrant): Promise<string> {
    const claims = encode(grant);
    return `${claims}.${await this.#mac("bearer", claims)}`;
  }

  async s3KeyPair(grant: RunGrant): Promise<S3KeyPair> {
    const accessKeyId = encode(grant);
    return { accessKeyId, secretAccessKey: await this.#mac("s3", accessKeyId) };
  }

  /** Null unless `token` is a signed grant that has not ended. */
  async verifyBearer(token: string, nowMs: number): Promise<RunGrant | null> {
    const dot = token.lastIndexOf(".");
    const claims = token.slice(0, dot);
    const grant = decode(claims);
    const mac = decodeCanonicalBase64Url(token.slice(dot + 1));
    if (!grant || mac?.length !== MAC_BYTES) return null;
    if (!(await crypto.subtle.verify("HMAC", await this.#key("bearer"), mac, utf8.encode(claims)))) return null;
    return hasEnded(grant, nowMs) ? null : grant;
  }

  /**
   * The grant a key ID claims, and the secret its requests must be signed with.
   * Nothing is proven until such a signature has been checked.
   */
  async claimedBy(accessKeyId: string): Promise<{ claimed: RunGrant; secretAccessKey: string } | null> {
    const claimed = decode(accessKeyId);
    return claimed && { claimed, secretAccessKey: await this.#mac("s3", accessKeyId) };
  }

  async #mac(purpose: string, text: string): Promise<string> {
    const mac = await crypto.subtle.sign("HMAC", await this.#key(purpose), utf8.encode(text));
    return bytesToBase64Url(new Uint8Array(mac));
  }

  #key(purpose: string): Promise<CryptoKey> {
    let key = this.#keys.get(purpose);
    if (!key) this.#keys.set(purpose, (key = deriveKey(this.#secret, purpose)));
    return key;
  }
}

export function hasEnded(grant: RunGrant, nowMs: number): boolean {
  return nowMs >= grant.expiresAt * 1000;
}

async function deriveKey(secret: string, purpose: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", utf8.encode(secret), "HKDF", false, ["deriveKey"]);
  const info = utf8.encode(`reearth-serve/run-grant/v1/${purpose}`);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

function encode(grant: RunGrant): string {
  return PREFIX + bytesToBase64Url(utf8.encode(JSON.stringify(runGrantSchema.parse(grant))));
}

function decode(claims: string): RunGrant | null {
  if (!claims.startsWith(PREFIX)) return null;
  const bytes = decodeCanonicalBase64Url(claims.slice(PREFIX.length));
  if (!bytes) return null;
  try {
    return runGrantSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    return null;
  }
}
