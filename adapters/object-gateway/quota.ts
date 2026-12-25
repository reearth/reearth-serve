import { hasEnded, type RunGrant } from "../../core/container/grant";
import { Refusal } from "./refusal";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const TIB = 1024 ** 4;

type Limits = { bytes: number; writes: number };

/** Four images of at most 1280 pixels, and room for the S3 client to try each again. */
const THUMBNAIL: Limits = { bytes: 64 * MIB, writes: 16 };

/**
 * What the extractor lets an archive expand to (container/archive-extractor/limits.go).
 * It stops itself first, with an error that the user can read.
 */
const MAX_EXTRACTED_BYTES = 4 * TIB;
const MAX_RATIO = 100;
const RATIO_FLOOR_BYTES = GIB;
/** Its entry list, manifest, checkpoints and log, for the million entries it allows. */
const BOOKKEEPING_BYTES = 16 * GIB;
/** A million files, the parts of 4 TiB in steps of 10 MiB, and as much again for uploads that were repeated. */
const EXTRACTION_WRITES = 4_000_000;

function extractionLimits(archiveSize: number): Limits {
  const extracted = Math.min(MAX_EXTRACTED_BYTES, Math.max(RATIO_FLOOR_BYTES, MAX_RATIO * archiveSize));
  return { bytes: 2 * extracted + BOOKKEEPING_BYTES, writes: EXTRACTION_WRITES };
}

type Usage = { lastGrant: RunGrant; limits?: Promise<Limits>; bytes: number; writes: number };

/**
 * How much the containers of a job, or one thumbnail run, may store, so that a
 * container that was taken over cannot fill the bucket.
 *
 * The runs of a job share one limit until the grant of the last one has ended,
 * because Serve starts a job again when its run fails. The counts are in
 * memory: several servers count on their own, and a restart begins again.
 */
export class RunQuotas {
  readonly #sizeOf: (key: string) => Promise<number>;
  readonly #now: () => number;
  readonly #usage = new Map<string, Usage>();

  constructor(sizeOf: (key: string) => Promise<number>, now: () => number) {
    this.#sizeOf = sizeOf;
    this.#now = now;
  }

  /**
   * Counts a write before it starts. Call the result when nothing was stored:
   * the bytes are free again, the request still counts.
   */
  async reserve(grant: RunGrant, bytes: number): Promise<() => void> {
    const usage = this.#usageOf(grant);
    let limits: Limits;
    try {
      limits = await (usage.limits ??= this.#limitsOf(grant));
    } catch (e) {
      usage.limits = undefined;
      throw e;
    }
    if (usage.writes + 1 > limits.writes || usage.bytes + bytes > limits.bytes) {
      throw new Refusal(403, "QuotaExceeded", "the job has stored as much as it may");
    }
    usage.writes += 1;
    usage.bytes += bytes;
    return () => void (usage.bytes -= bytes);
  }

  #usageOf(grant: RunGrant): Usage {
    const id = JSON.stringify(grant.kind === "thumbnail" ? grant : [grant.kind, grant.jobId]);
    let usage = this.#usage.get(id);
    if (!usage || hasEnded(usage.lastGrant, this.#now())) {
      for (const [other, { lastGrant }] of this.#usage) if (hasEnded(lastGrant, this.#now())) this.#usage.delete(other);
      usage = { lastGrant: grant, bytes: 0, writes: 0 };
      this.#usage.set(id, usage);
    }
    if (grant.expiresAt > usage.lastGrant.expiresAt) usage.lastGrant = grant;
    return usage;
  }

  async #limitsOf(grant: RunGrant): Promise<Limits> {
    return grant.kind === "thumbnail" ? THUMBNAIL : extractionLimits(await this.#sizeOf(grant.sourceKey));
  }
}
