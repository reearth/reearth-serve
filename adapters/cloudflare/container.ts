import { Container } from "@cloudflare/containers";
import { extractionGrant, MIN_GRANT_SECRET_LENGTH, RunGrantCodec, verificationGrant, type RunGrant } from "../../core/container/grant";
import { archiveExtractorEnv } from "../container/run-env";
import { integrityVerifierEnv, objectStoreEnv, type ObjectStoreCredentials } from "./container-env";
import { R2PresignedUrlGenerator } from "./presigned";
import { scopedObjectStoreEnv, scopedCredentialsOn } from "./scoped-credentials";
import { legacyThumbKey, versionThumbKey } from "../../core/asset/usecase/shared";
import { THUMBNAIL_CONTENT_TYPE, THUMBNAIL_SIZES, thumbnailFilename, type ThumbnailSize } from "../../core/thumbnail/sizes";
import { readThumbnailResult } from "./thumbnail-result";
import type {
  ArchiveExtractorParams,
  ContainerLauncher,
  IntegrityVerifierOutcome,
  IntegrityVerifierParams,
  ThumbnailGeneratorParams,
} from "../../core/container/port";
import type { FileStorage } from "../../core/asset/repository";
import { hashSmallObject } from "./small-object";

export type { ObjectStoreCredentials } from "./container-env";

// Hard ceiling on a single extraction run. Activity renewal (below) keeps the
// container alive while the Go process works, so a hung process would
// otherwise be renewed forever. 24h matches the cleanup cron's stuck-job
// threshold (EXTRACTION_STUCK_THRESHOLD_SECONDS default).
const EXTRACTOR_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;

// A queue consumer waits for the container and may run for at most 15 minutes,
// so a signed URL never has to outlive that.
const THUMBNAIL_URL_TTL_SECONDS = 15 * 60;

// An image that makes the container die would do so on every retry. The time is
// longer than one message is retried, and short enough to try again later.
const MAX_UNANSWERED_RUNS = 3;
const UNANSWERED_RUNS_KEPT_MS = 3 * 60 * 60 * 1000;
const STOP_WAIT_MS = 10_000;
const UNANSWERED_RUNS_KEY = "unansweredRuns";

export class ArchiveExtractorContainer extends Container {
  defaultPort = 8080;
  sleepAfter = "5m";
  enableInternet = true;

  private extractionStartedAt = 0;

  // Called via JSRPC from CloudflareContainerLauncher
  async startExtraction(envVars: Record<string, string>): Promise<string> {
    this.envVars = envVars;
    this.extractionStartedAt = Date.now();
    try {
      await this.start();
      return "started";
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("Container start failed:", msg);
      return `error: ${msg}`;
    }
  }

  // Extraction is a background job: after startExtraction() the container
  // receives no inbound requests, so the activity timeout always expires
  // mid-work and the default implementation would kill a healthy extraction
  // after `sleepAfter` (observed as jobs silently stuck in `running`). The Go
  // process exits on its own when extraction completes or fails, so on expiry
  // we probe its health endpoint: alive → renew and keep working, gone →
  // stop the container.
  override async onActivityExpired(): Promise<void> {
    if (!this.ctx.container?.running) {
      return;
    }
    const expired =
      this.extractionStartedAt > 0 &&
      Date.now() - this.extractionStartedAt > EXTRACTOR_MAX_LIFETIME_MS;
    if (!expired) {
      try {
        const res = await this.containerFetch("http://container/health", { method: "GET" });
        if (res.ok) {
          this.renewActivityTimeout();
          return;
        }
      } catch {
        // Probe failed — the process is gone or wedged; fall through to stop.
      }
    }
    await this.stop();
  }
}

// Synchronous thumbnail generator. Unlike the extractor (long-running,
// callback-based), thumbnail generation is short enough to hold open as a
// regular HTTP request — the queue consumer awaits the response before acking.
export class ThumbnailContainer extends Container {
  defaultPort = 8080;
  // Only for an instance that `generate` could not stop itself.
  sleepAfter = "2m";
  enableInternet = true;

  private runs = 0;
  private lastRunAt = 0;
  private stopping = Promise.resolve();

  async generate(envVars: Record<string, string>, request: object): Promise<Response> {
    this.envVars = envVars;
    this.runs++;
    this.lastRunAt = Date.now();
    try {
      // Until it is gone, an instance still looks as if it could take the run.
      await this.stopping;
      const unanswered = await this.unansweredRuns();
      // An error and not a refusal: the retries go on without a container and
      // end in the dead-letter queue, from where the message can be sent again.
      if (unanswered >= MAX_UNANSWERED_RUNS) {
        throw new Error(`not run again: the container stopped ${unanswered} times while it worked on this image`);
      }
      await this.startAndWaitForPorts(8080);
      // Counted before the run, so that one whose end nobody sees counts as well.
      // A start that fails does not: it says nothing about the image.
      await this.ctx.storage.put(UNANSWERED_RUNS_KEY, { count: unanswered + 1, at: Date.now() });
      const res = await this.containerFetch(
        new Request("http://container/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
        }),
      );
      // Read here, because the instance is stopped before the caller reads it.
      const answer = new Response(await res.arrayBuffer(), { status: res.status });
      // The base class answers in plain text when it lost the container.
      if (res.headers.get("Content-Type") === "application/json") await this.ctx.storage.delete(UNANSWERED_RUNS_KEY);
      return answer;
    } finally {
      this.runs--;
      if (this.runs === 0) this.release();
    }
  }

  private async unansweredRuns(): Promise<number> {
    const runs = await this.ctx.storage.get<{ count: number; at: number }>(UNANSWERED_RUNS_KEY);
    return runs && Date.now() - runs.at < UNANSWERED_RUNS_KEPT_MS ? runs.count : 0;
  }

  // An instance serves one image. Left idle, it would count towards
  // max_instances for `sleepAfter`, and a burst of uploads would find none
  // free. Not awaited: the answer does not depend on it.
  private release(): void {
    const stopped = this.destroy().catch((e: unknown) => console.error("Thumbnail container did not stop:", e));
    // A stop that never ends must not hold up the next run for good.
    this.stopping = Promise.race([stopped, new Promise<void>((resolve) => setTimeout(resolve, STOP_WAIT_MS))]);
  }

  // The base class counts the time since a request started, so it would stop
  // the container in the middle of a run that takes longer than sleepAfter.
  // The container ends a run by itself after ten minutes. One that is still
  // open after the time a queue consumer may wait has lost its container.
  override async onActivityExpired(): Promise<void> {
    const waiting = this.runs > 0 && Date.now() - this.lastRunAt < THUMBNAIL_URL_TTL_SECONDS * 1000;
    if (!waiting) await super.onActivityExpired();
  }
}

export interface CloudflareContainerConfig {
  archiveExtractor: DurableObjectNamespace | null;
  thumbnailGenerator: DurableObjectNamespace | null;
  baseUrl: string;
  objectStore: ObjectStoreCredentials | null;
  /** R2_SCOPED_CREDENTIALS as set. Read at each launch, so a wrong value stops these runs and nothing else. */
  scopedCredentials: string | undefined;
  internalApiSecret: string | null;
  /** Read directly to hash small objects without a container. */
  storage: FileStorage;
  archiveIndex: boolean;
}

export class CloudflareContainerLauncher implements ContainerLauncher {
  constructor(private readonly config: CloudflareContainerConfig) {}

  get archiveExtractorAvailable(): boolean {
    return Boolean(
      this.config.archiveExtractor &&
      this.config.objectStore &&
      // Without the shared secret the container cannot authenticate its
      // status callbacks, so launching it would just produce 401s.
      this.config.internalApiSecret,
    );
  }

  async launchArchiveExtractor(params: ArchiveExtractorParams): Promise<void> {
    const { archiveExtractor } = this.config;
    if (!archiveExtractor) throw new Error("archive extractor container is not configured");

    // One instance per job, so a version's run never lands on the instance
    // extracting the asset's own archive. An asset's job ID is its asset ID,
    // so those instances keep their names.
    const id = archiveExtractor.idFromName(params.jobId);
    const stub = archiveExtractor.get(id) as DurableObjectStub & ArchiveExtractorContainer;

    const envVars = {
      ...(await this.accessEnv(extractionGrant(params, Date.now()))),
      ...archiveExtractorEnv(params, { archiveIndex: this.config.archiveIndex }),
    };

    // startExtraction catches container.start() failures internally (a thrown
    // error would otherwise be swallowed by the JSRPC boundary) and reports
    // them in its return value. Ignoring it meant a capacity-exhausted start
    // ("no instance available") looked like success: the queue message was
    // acked and the job sat in `pending` until the cleanup cron noticed.
    const result = await stub.startExtraction(envVars);
    if (result !== "started") {
      throw new Error(`extractor container failed to start: ${result}`);
    }
  }

  /**
   * What a run may reach. The container parses an untrusted archive, so it may
   * report on its own job only, and never sees the shared secret.
   */
  private async accessEnv(grant: RunGrant): Promise<Record<string, string>> {
    const { objectStore, internalApiSecret, scopedCredentials, baseUrl } = this.config;
    if (!objectStore || !internalApiSecret) throw new Error("archive extractor container is not configured");
    // First, because it refuses a grant with an ID that is not safe in a key prefix.
    const bearer = await codecOf(internalApiSecret).bearer(grant);
    const store = scopedCredentialsOn(scopedCredentials) ? await scopedObjectStoreEnv(objectStore, grant, Date.now()) : objectStoreEnv(objectStore);
    return { ...store, WORKER_API_URL: baseUrl, INTERNAL_API_SECRET: bearer };
  }

  // Hash verification (ADR-017 §2) runs in the extractor's image and Durable
  // Object class, with MODE=verify. It needs exactly what extraction needs —
  // S3 credentials to stream the object and the secret to call back — and is
  // as long-running (a 250 GiB object), so a separate class would duplicate
  // the image, the lifetime handling and the capacity settings for no gain.
  get integrityVerifierAvailable(): boolean {
    return this.archiveExtractorAvailable;
  }

  async verifyIntegrity(params: IntegrityVerifierParams): Promise<IntegrityVerifierOutcome> {
    const { archiveExtractor } = this.config;
    if (!archiveExtractor) throw new Error("archive extractor container is not configured");
    const sha256 = await hashSmallObject(this.config.storage, params.objectKey);
    if (sha256) return { sha256 };
    // Its own instance per job, never the one extracting the same asset.
    const stub = archiveExtractor.get(archiveExtractor.idFromName(`verify:${params.jobId}`)) as
      DurableObjectStub & ArchiveExtractorContainer;
    const result = await stub.startExtraction({
      ...(await this.accessEnv(verificationGrant(params, Date.now()))),
      ...integrityVerifierEnv(params),
    });
    if (result !== "started") {
      throw new Error(`verifier container failed to start: ${result}`);
    }
    return { started: true };
  }

  get thumbnailGeneratorAvailable(): boolean {
    return Boolean(this.config.thumbnailGenerator && this.config.objectStore);
  }

  async generateThumbnails(params: ThumbnailGeneratorParams): Promise<{ sizes: ThumbnailSize[] }> {
    const { thumbnailGenerator, objectStore } = this.config;
    if (!thumbnailGenerator) {
      throw new Error("THUMBNAIL_GENERATOR binding is not configured");
    }
    if (!objectStore) {
      throw new Error("R2 S3 credentials are not configured");
    }

    // One DO instance per (asset, version), so concurrent requests for the same
    // source share one container, where each does the work. Bursts targeting
    // different assets spread across max_instances.
    const idName = params.versionId ? `${params.assetId}:${params.versionId}` : params.assetId;
    const id = thumbnailGenerator.idFromName(idName);
    const stub = thumbnailGenerator.get(id) as DurableObjectStub & {
      generate(envVars: Record<string, string>, request: object): Promise<Response>;
    };

    const request = {
      assetId: params.assetId,
      versionId: params.versionId ?? "",
      sourceKey: params.sourceKey,
      contentType: params.contentType,
      ...(await signThumbnailUrls(new R2PresignedUrlGenerator(objectStore), params)),
    };
    // No object store key: the container opens files that users uploaded.
    const res = await stub.generate({}, request);
    return readThumbnailResult(res);
  }
}

function codecOf(internalApiSecret: string): RunGrantCodec {
  if (internalApiSecret.length < MIN_GRANT_SECRET_LENGTH) {
    throw new Error(`containers need INTERNAL_API_SECRET with at least ${MIN_GRANT_SECRET_LENGTH} random characters`);
  }
  return new RunGrantCodec(internalApiSecret);
}

async function signThumbnailUrls(signer: R2PresignedUrlGenerator, params: ThumbnailGeneratorParams) {
  const thumbnailUrls = await Promise.all(
    THUMBNAIL_SIZES.map(async (size) => {
      const filename = thumbnailFilename(size);
      const key = params.versionId
        ? versionThumbKey(params.assetId, params.versionId, filename)
        : legacyThumbKey(params.assetId, filename);
      const { url } = await signer.generatePutUrl(key, THUMBNAIL_CONTENT_TYPE, THUMBNAIL_URL_TTL_SECONDS);
      return [size, url] as const;
    }),
  );
  return {
    sourceUrl: await signer.generateGetUrl(params.sourceKey, THUMBNAIL_URL_TTL_SECONDS),
    thumbnailUrls: Object.fromEntries(thumbnailUrls),
  };
}
