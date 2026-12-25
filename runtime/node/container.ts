import type {
  ArchiveExtractorParams,
  ContainerLauncher,
  IntegrityVerifierOutcome,
  IntegrityVerifierParams,
  ThumbnailGeneratorParams,
} from "../../core/container/port";
import { hashInProcess } from "../../adapters/container/integrity";
import type { FileStorage } from "../../core/asset/repository";

/**
 * The `CONTAINER_LAUNCHER=none` launcher: there is no out-of-process worker.
 *
 * `archiveExtractorAvailable` is false, which is the signal the extraction
 * consumer already understands — it backs the messages off by five minutes
 * instead of burning their retry budget, and logs why. An image that would go
 * to libvips is refused before it gets here, because
 * `Deps.thumbnails.generators.container` is false.
 *
 * Hash verification (ADR-017 §2) needs no container, so it still runs.
 */
export class UnavailableContainerLauncher implements ContainerLauncher {
  readonly archiveExtractorAvailable = false;
  readonly thumbnailGeneratorAvailable = false;
  readonly integrityVerifierAvailable = true;

  constructor(private readonly storage: FileStorage) {}

  async launchArchiveExtractor(params: ArchiveExtractorParams): Promise<void> {
    throw new Error(
      `no container launcher configured; cannot extract ${params.archiveFilename} (asset ${params.assetId})`,
    );
  }

  async generateThumbnails(params: ThumbnailGeneratorParams): Promise<never> {
    throw new Error(
      `no container launcher configured; cannot thumbnail ${params.sourceKey} (asset ${params.assetId})`,
    );
  }

  async verifyIntegrity(params: IntegrityVerifierParams): Promise<IntegrityVerifierOutcome> {
    return hashInProcess(this.storage, params);
  }
}
