import { extractionGrant, thumbnailGrant, type RunGrant, type RunGrantCodec } from "../../core/container/grant";
import type { ArchiveExtractorParams, ThumbnailGeneratorParams } from "../../core/container/port";
import { GATEWAY_BUCKET, GATEWAY_PATH } from "../object-gateway/address";

export type RunEnvironment = Record<string, string>;

export type RunEnvironmentOptions = {
  grants: RunGrantCodec;
  /** Origin at which containers reach this server. */
  callbackUrl: string;
  /** Whether extractions also write an index of their archive. */
  archiveIndex: boolean;
  now?: () => number;
};

/** The extractor's own default, sized for a much larger container. */
const MAX_CONCURRENCY = 48;
const UPLOAD_BUFFER_MIB = 10;

/**
 * Turns the parameters of a run into the environment of its container, for
 * every launcher whose containers use the object gateway.
 *
 * A container parses untrusted files, so what it gets is worth nothing beyond
 * its own run: no key of the store, no shared secret, no setting of the server.
 */
export class RunEnvironments {
  readonly #grants: RunGrantCodec;
  readonly #callbackUrl: string;
  readonly #archiveIndex: boolean;
  readonly #now: () => number;

  constructor({ grants, callbackUrl, archiveIndex, now = Date.now }: RunEnvironmentOptions) {
    this.#grants = grants;
    this.#callbackUrl = callbackUrl;
    this.#archiveIndex = archiveIndex;
    this.#now = now;
  }

  async extraction(params: ArchiveExtractorParams, { memoryMiB }: { memoryMiB: number }): Promise<RunEnvironment> {
    const grant = extractionGrant(params, this.#now());
    return {
      ...(await this.#objectStore(grant)),
      ...archiveExtractorEnv(params, { archiveIndex: this.#archiveIndex }),
      WORKER_API_URL: this.#callbackUrl,
      INTERNAL_API_SECRET: await this.#grants.bearer(grant),
      MAX_CONCURRENCY: String(uploadsFor(memoryMiB)),
      // Half of the memory holds upload buffers. Go would let garbage grow to as much again.
      GOMEMLIMIT: `${Math.floor(memoryMiB * 0.8)}MiB`,
    };
  }

  async thumbnail(params: ThumbnailGeneratorParams): Promise<RunEnvironment> {
    const { assetId, versionId, sourceKey, contentType } = params;
    return {
      ...(await this.#objectStore(thumbnailGrant(params, this.#now()))),
      THUMBNAIL_REQUEST: JSON.stringify({ assetId, versionId, sourceKey, contentType }),
    };
  }

  async #objectStore(grant: RunGrant): Promise<RunEnvironment> {
    const { accessKeyId, secretAccessKey } = await this.#grants.s3KeyPair(grant);
    return {
      OBJECT_STORE_ENDPOINT: `${this.#callbackUrl}${GATEWAY_PATH}`,
      OBJECT_STORE_ACCESS_KEY_ID: accessKeyId,
      OBJECT_STORE_SECRET_ACCESS_KEY: secretAccessKey,
      OBJECT_STORE_BUCKET: GATEWAY_BUCKET,
      OBJECT_STORE_REGION: "auto",
      OBJECT_STORE_PATH_STYLE: "true",
      AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
      AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
    };
  }
}

/** Uploads that fit in half of the memory at 10 MiB each, the ratio ADR-008 recommends. */
export function uploadsFor(memoryMiB: number): number {
  return Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(memoryMiB / 2 / UPLOAD_BUFFER_MIB)));
}

/** The archive extractor's run parameters, addressed by job (ADR-005, amendment 2026-11-05). */
export function archiveExtractorEnv(params: ArchiveExtractorParams, options: { archiveIndex: boolean }): RunEnvironment {
  return {
    JOB_ID: params.jobId,
    ASSET_ID: params.assetId,
    ...(params.versionId && { VERSION_ID: params.versionId }),
    ARCHIVE_KEY: params.archiveKey,
    ARCHIVE_FILENAME: params.archiveFilename,
    ARCHIVE_FORMAT: params.archiveFormat,
    ...(options.archiveIndex && { ARCHIVE_INDEX: "true" }),
  };
}
