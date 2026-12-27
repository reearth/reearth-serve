import { setTimeout as sleep } from "node:timers/promises";
import type { ArchiveExtractorParams, IntegrityVerifierOutcome, IntegrityVerifierParams, ThumbnailGeneratorParams } from "../../core/container/port";
import { ThumbnailTimeout } from "../../core/thumbnail/port";
import type { ThumbnailSize } from "../../core/thumbnail/sizes";
import { CALL_TIMEOUT_MS } from "./cloud-api";
import { hashInProcess } from "./integrity";
import type { LauncherParts, Leases, RunLauncher } from "./launcher";
import { requireReported, RunWatch } from "./run-watch";
import type { RunEnvironment } from "./run-env";
import { thumbnailResult } from "./thumbnails";

const EXTRACTION_LIMIT_MS = 24 * 60 * 60 * 1000;
const POLL_MS = 3000;
/** Both waits are approximate: a question that is under way is not cut short. */
const LEASE_WAIT_MS = 10 * 1000;
const LISTED_WAIT_MS = 6 * 1000;

const START_LEASE_SECONDS = 120;
/** The most calls that `RunService.start` makes: one for fresh credentials and the start itself. */
export const CALLS_PER_START = 2;
/** For what the server does itself before, between and after those calls, such as signing. */
const OWN_WORK_MS = 4 * 1000;
/** How far the clocks of two servers may be apart. */
const CLOCK_MARGIN_MS = 30 * 1000;
/** What the lease has to cover from the moment a start begins until every server can count the run. */
const START_NEEDS_MS = CALLS_PER_START * CALL_TIMEOUT_MS + OWN_WORK_MS + LISTED_WAIT_MS + CLOCK_MARGIN_MS;
const START_WITHIN_MS = START_LEASE_SECONDS * 1000 - START_NEEDS_MS;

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
  /** Also succeeds when the run has ended already. */
  stop(id: string): Promise<void>;
}

export type CloudLauncherOptions = LauncherParts & {
  service: RunService;
  leases: Leases;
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
  readonly #watch = new RunWatch();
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
        throw new ThumbnailTimeout(`the thumbnail run ${id} was not done after ${thumbnailTimeoutSeconds} seconds`);
      }
      await sleep(pollMs);
    }
    return thumbnailResult(storage, params, { status, reason: status === 0 ? "" : `see the log of run ${id}` });
  }

  async verifyIntegrity(params: IntegrityVerifierParams): Promise<IntegrityVerifierOutcome> {
    return hashInProcess(this.#options.storage, params);
  }

  async sweep(): Promise<void> {
    const { service, thumbnailTimeoutSeconds, phaseOf } = this.#options;
    const limits: [RunKind, number][] = [["extract", EXTRACTION_LIMIT_MS]];
    // Whoever waits for a thumbnail run stops it, unless that server is gone.
    if (thumbnailTimeoutSeconds !== null) limits.push(["thumbnail", thumbnailTimeoutSeconds * 2000]);
    for (const [kind, limit] of limits) {
      const runs = await service.active(kind);
      if (kind === "extract") this.#watch.keepOnly(runs.map(({ id }) => id));
      for (const run of runs) {
        try {
          const tooOld = this.#now() - run.createdAt > limit;
          if (!tooOld && !(kind === "extract" && this.#watch.shouldStop(run, await phaseOf(run.subject), this.#now()))) continue;
          console.log(`Stopping run ${run.id}: ${tooOld ? `it is older than ${limit / 1000} seconds` : "its job is over, or has heard nothing from it"}`);
          await service.stop(run.id);
        } catch (e) {
          // The next sweep tries again.
          console.error(`Could not stop run ${run.id}:`, e);
        }
      }
    }
  }

  async check(): Promise<void> {
    const { service } = this.#options;
    await Promise.all([service.active("extract"), this.thumbnailGeneratorAvailable && service.active("thumbnail")]);
  }

  async addressesOfJobs(): Promise<null> {
    return null;
  }

  /** The new run's ID, or null when one for the same subject goes on already. */
  #start(kind: RunKind, subject: string, env: RunEnvironment): Promise<string | null> {
    const started = this.#starting.then(() => this.#startUnderLease(kind, subject, env));
    this.#starting = started.catch(() => {});
    return started;
  }

  /**
   * The runs of all servers count together, so they take turns at counting and
   * starting. That holds while a start keeps within `START_NEEDS_MS`. A pause of
   * the server, a cloud that goes on with a call after its timeout or lists the
   * run later, and clocks further apart can each break it.
   */
  async #startUnderLease(kind: RunKind, subject: string, env: RunEnvironment): Promise<string | null> {
    const { leases, service, phaseOf, maxRunning } = this.#options;
    const key = `run-start:${kind}`;
    const token = crypto.randomUUID();
    try {
      if (!(await this.#waitFor(LEASE_WAIT_MS, () => leases.takeLease(key, token, START_LEASE_SECONDS)))) {
        throw new Error("no capacity: another server is starting a run");
      }
      const active = await service.active(kind);
      if (active.some((run) => run.subject === subject)) {
        if (kind === "extract") requireReported(await phaseOf(subject));
        return null;
      }
      if (active.length >= maxRunning) throw new Error(`no capacity: ${active.length} containers are running`);
      const extendedAt = this.#now();
      const extended = await leases.extendLease(key, token, START_LEASE_SECONDS);
      if (!extended || this.#now() - extendedAt > START_WITHIN_MS) throw new Error("no capacity: another server may have started a run");
      try {
        return await service.start(kind, subject, env);
      } finally {
        // The next count has to see the run. A start that failed without an answer may have made one too.
        await this.#waitFor(LISTED_WAIT_MS, async () => {
          const runs = await service.active(kind).catch(() => []);
          return runs.some((run) => run.subject === subject);
        });
      }
    } finally {
      // Also after a take that failed, because the database may have written it.
      await leases.releaseLease(key, token).catch((e: unknown) => console.error("Could not release the lease for starting a run; it ends by itself:", e));
    }
  }

  /** False when an answer that comes after `limitMs` is still no. */
  async #waitFor(limitMs: number, ask: () => Promise<boolean>): Promise<boolean> {
    const deadline = this.#now() + limitMs;
    while (!(await ask())) {
      if (this.#now() >= deadline) return false;
      await sleep(this.#options.pollMs ?? POLL_MS);
    }
    return true;
  }
}
