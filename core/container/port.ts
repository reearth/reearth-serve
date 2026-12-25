/**
 * Provider-independent port for the out-of-process workers (ADR-012 §1).
 *
 * Archive extraction, hash verification and large-image thumbnailing run outside the request
 * process. On Cloudflare that is a Container bound to a Durable Object
 * (`adapters/cloudflare/container.ts`); elsewhere it could be a `docker run`, a
 * Cloud Run job, or nothing at all. The consumers only need to know whether a
 * launcher exists and how to ask it for work.
 */
import type { ArchiveFormat } from "../asset/model";
import type { ThumbnailSize } from "../thumbnail/sizes";

export interface ContainerLauncher {
  /**
   * Whether archive extraction can be launched at all. False means deploy-time
   * configuration is missing — a permanent problem, not a transient one — so
   * callers back off instead of burning their retry budget.
   */
  readonly archiveExtractorAvailable: boolean;
  launchArchiveExtractor(params: ArchiveExtractorParams): Promise<void>;
  /**
   * Whether the out-of-process thumbnail generator exists. Without it, images
   * beyond the in-process limits, and every GIF, get no thumbnails.
   */
  readonly thumbnailGeneratorAvailable: boolean;
  /**
   * Runs the out-of-process thumbnail generator and reports the sizes it wrote.
   * Throws if it is unavailable, and `PermanentThumbnailFailure` for a source
   * that would fail again.
   */
  generateThumbnails(params: ThumbnailGeneratorParams): Promise<{ sizes: ThumbnailSize[] }>;
  /**
   * Whether `verifyIntegrity` can run. False has the same meaning as for the
   * extractor: deploy-time configuration is missing, so back off.
   */
  readonly integrityVerifierAvailable: boolean;
  /**
   * Hash a stored object once (ADR-017 §2). A verifier that can do it in
   * process, for this object, returns the hash; one that starts an out-of-process run returns
   * `{ started: true }`, and the run reports through
   * `POST /api/internal/jobs/:id/status` instead. Either way the result reaches
   * the same use case (`core/integrity/verification.ts`), so nothing above the
   * port knows which runtime it is on. Throws on a transient failure — the
   * caller retries.
   */
  verifyIntegrity(params: IntegrityVerifierParams): Promise<IntegrityVerifierOutcome>;
}

export interface IntegrityVerifierParams {
  jobId: string;
  assetId: string;
  /** The stored object to hash, as stored (gzip included). */
  objectKey: string;
}

export type IntegrityVerifierOutcome = { started: true } | { sha256: string };

export interface ArchiveExtractorParams {
  jobId: string;
  assetId: string;
  versionId?: string;
  archiveKey: string;
  archiveFilename: string;
  archiveFormat: ArchiveFormat;
}

export interface ThumbnailGeneratorParams {
  assetId: string;
  versionId?: string;
  sourceKey: string;
  contentType: string;
}
