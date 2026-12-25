import { setTimeout as sleep } from "node:timers/promises";
import type { ArchiveExtractorParams, IntegrityVerifierOutcome, IntegrityVerifierParams, ThumbnailGeneratorParams } from "../../core/container/port";
import type { ThumbnailSize } from "../../core/thumbnail/sizes";
import { hashInProcess } from "./integrity";
import type { LauncherParts, RunLauncher } from "./launcher";
import type { RunEnvironment } from "./run-env";
import { thumbnailResult } from "./thumbnails";

const EXTRACTION_LIMIT_MS = 24 * 60 * 60 * 1000;
const POLL_MS = 3000;

export type RunKind = "extract" | "thumbnail";

/** `subject` is what the run was started for. `createdAt` is in Unix milliseconds. */
export type ActiveRun = { id: string; subject: string; createdAt: number };

/** The part of a cloud's container service that starting and stopping runs takes. */
export interface RunService {
  /** Runs that have not ended, those that still wait for a machine included. */
  active(kind: RunKind): Promise<ActiveRun[]>;
  /** Returns the new run's ID. */
  start(kind: RunKind, subject: string, env: RunEnvironment): Promise<string>;
  /** Null while the run goes on. */
  exitStatus(id: string): Promise<number | null>;
  stop(id: string): Promise<void>;
}

export type CloudLauncherOptions = LauncherParts & {
  service: RunService;
  extractorMemoryMiB: number;
  maxRunning: number;
  /** Null leaves large images without thumbnails. */
  thumbnailTimeoutSeconds: number | null;
  now?: () => number;
  pollMs?: number;
};

/** Runs each job in a container that a cloud starts for it and throws away. */
export class CloudContainerLauncher implements RunLauncher {
  readonly archiveExtractorAvailable = true;
  readonly integrityVerifierAvailable = true;
  readonly #options: CloudLauncherOptions;
  readonly #now: () => number;
  /** Counting the runs and starting one must not interleave. */
  #starting: Promise<unknown> = Promise.resolve();

  constructor(options: CloudLauncherOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  get thumbnailGeneratorAvailable(): boolean {
    return this.#options.thumbnailTimeoutSeconds !== null;
  }

  /** Returns once the job's run is accepted, also when that was before the call. */
  async launchArchiveExtractor(params: ArchiveExtractorParams): Promise<void> {
    const { environments, extractorMemoryMiB } = this.#options;
    const env = await environments.extraction(params, { memoryMiB: extractorMemoryMiB });
    await this.#start("extract", params.jobId, env);
  }

  async generateThumbnails(params: ThumbnailGeneratorParams): Promise<{ sizes: ThumbnailSize[] }> {
    const { environments, service, storage, thumbnailTimeoutSeconds, pollMs = POLL_MS } = this.#options;
    if (thumbnailTimeoutSeconds === null) throw new Error("no container for thumbnails is configured");
    const env = await environments.thumbnail(params);
    const id = await this.#start("thumbnail", [params.assetId, params.versionId].filter(Boolean).join("/"), env);
    if (id === null) throw new Error("another run makes thumbnails of this image");

    const deadline = this.#now() + thumbnailTimeoutSeconds * 1000;
    let status: number | null;
    while ((status = await service.exitStatus(id)) === null) {
      if (this.#now() >= deadline) {
        await service.stop(id);
        throw new Error(`the thumbnail run ${id} was not done after ${thumbnailTimeoutSeconds} seconds`);
      }
      await sleep(pollMs);
    }
    return thumbnailResult(storage, params, { status, reason: status === 0 ? "" : `see the log of run ${id}` });
  }

  async verifyIntegrity(params: IntegrityVerifierParams): Promise<IntegrityVerifierOutcome> {
    return hashInProcess(this.#options.storage, params);
  }

  async sweep(): Promise<void> {
    const { service, thumbnailTimeoutSeconds } = this.#options;
    const limits: [RunKind, number][] = [["extract", EXTRACTION_LIMIT_MS]];
    // Whoever waits for a thumbnail run stops it, unless that server is gone.
    if (thumbnailTimeoutSeconds !== null) limits.push(["thumbnail", thumbnailTimeoutSeconds * 2000]);
    for (const [kind, limit] of limits) {
      for (const run of await service.active(kind)) {
        if (this.#now() - run.createdAt <= limit) continue;
        console.log(`Stopping run ${run.id}: it is older than ${limit / 1000} seconds`);
        await service.stop(run.id);
      }
    }
  }

  async check(): Promise<void> {
    await this.#active();
  }

  /** The new run's ID, or null when one for the same subject goes on already. */
  #start(kind: RunKind, subject: string, env: RunEnvironment): Promise<string | null> {
    const started = this.#starting.then(async () => {
      const active = await this.#active();
      if (active.some((run) => run.kind === kind && run.subject === subject)) return null;
      if (active.length >= this.#options.maxRunning) throw new Error(`no capacity: ${active.length} containers are running`);
      return this.#options.service.start(kind, subject, env);
    });
    this.#starting = started.catch(() => {});
    return started;
  }

  async #active(): Promise<(ActiveRun & { kind: RunKind })[]> {
    const kinds: RunKind[] = this.thumbnailGeneratorAvailable ? ["extract", "thumbnail"] : ["extract"];
    const runs = await Promise.all(kinds.map(async (kind) => (await this.#options.service.active(kind)).map((run) => ({ ...run, kind }))));
    return runs.flat();
  }
}
