import { setTimeout as sleep } from "node:timers/promises";
import type { BlockList } from "node:net";
import type { SqlClient } from "../../core/sql/port";
import type { Deps } from "../../core/types";
import type { ExtractionMessage } from "../../core/extraction/handler";
import type { ThumbnailMessage } from "../../core/thumbnail/queue";
import type { VerificationMessage } from "../../core/integrity/verification";
import type { BackfillMessage } from "../../core/integrity/backfill";
import { SqlIntegrityBackfillStore } from "../../adapters/sql/integrity-backfill";
import { KeyValueSessionStore, KeyValueUploadSessionStore } from "../../core/kv/stores";
import {
  SqlCleanupPendingStore, SqlJobStore, SqlMetadataStore,
  SqlProjectStore, SqlStorageUsageStore, SqlVersionStore,
} from "../../adapters/sql/stores";
import { buildTenancy, serviceAuthorizer } from "../../adapters/tenancy";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { SqlSiteHostStore } from "../../adapters/sql/site-hosts";
import { SqlCompatStore } from "../../adapters/sql/compat";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { DohDnsResolver } from "../../adapters/doh/dns";
import { NoopProvisioner } from "../../core/site/provisioner";
import { apexHost } from "../../core/site/middleware";
import { SqlJobQueue } from "../../adapters/sql/queue";
import { SqlKeyValue } from "../../adapters/sql/kv";
import { DatabaseUnavailable } from "../../adapters/libsql/client";
import { openLibsqlClient } from "../../adapters/libsql/migrate";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { S3Client } from "../../adapters/s3/client";
import { RunEnvironments } from "../../adapters/container/run-env";
import { ObjectGateway } from "../../adapters/object-gateway/gateway";
import { phaseOf, RunLookup } from "../../adapters/object-gateway/runs";
import { RunGrantCodec } from "../../core/container/grant";
import { S3PresignedUrlGenerator } from "../../adapters/s3/presigned";
import { S3FileStorage } from "../../adapters/s3/storage";
import {
  createSqliteClient,
  DOMAIN_MIGRATIONS,
  NODE_MIGRATIONS,
} from "../../adapters/memory/sqlite-node";
import { WebCryptoDeliveryTokenCodec } from "../../adapters/webcrypto/delivery-token";
import { UnavailableContainerLauncher } from "./container";
import { loadConfig, type Env, type NodeConfig } from "./config";
import { PLAIN_NODE, type Platform } from "./platform";
import { ThumbnailThread } from "./thumbnail/generator";
import { createArchiveCache } from "../../core/archive";

// The domain schema plus the queue/kv tables that only exist off Cloudflare.
const MIGRATIONS = [DOMAIN_MIGRATIONS, NODE_MIGRATIONS];

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** About five hours of waiting for a free container, as on Cloudflare. */
const EXTRACTION_MAX_ATTEMPTS = 20;
const DATABASE_RETRY_MS = 2000;

// A Node process has no Workers subrequest cap, so the cleanup loop gets a much
// larger budget than Cloudflare's 700. It is still finite: the number bounds how
// much work one cron tick does before yielding.
const CLEANUP_SUBREQUEST_BUDGET = 100_000;

export type NodeRuntime = {
  config: NodeConfig;
  deps: Deps;
  /**
   * Concrete queues, so the cron can drain them (the port has no consumer side).
   * The extraction queue also carries hash verification runs (ADR-017 §2)
   * and hash backfill runs (P4).
   */
  extractionQueue: SqlJobQueue<ExtractionMessage | VerificationMessage | BackfillMessage>;
  thumbnailQueue: SqlJobQueue<ThumbnailMessage>;
  /** Concrete KeyValue, so the cron can sweep expired rows. */
  kv: SqlKeyValue;
  /** The object store as containers see it. Null without a launcher. */
  objectGateway: ObjectGateway | null;
  /** Makes thumbnails outside the thread that serves requests. */
  thumbnailThread: ThumbnailThread;
  /** Removes containers that ended or ran for too long. */
  sweepContainers: () => Promise<void>;
  /** Asked once at startup. Rejects when the launcher's settings cannot work. */
  addressesOfJobs: () => Promise<BlockList | null>;
};

/**
 * Node composition root (ADR-012 §1): the one place that turns environment
 * variables into `Deps`. Everything below it is the same code the Worker runs.
 *
 * The backing services are the provider-independent adapters — SQLite for the
 * repositories, the `kv` table for sessions and the JWKS cache, the
 * `queue_messages` outbox for jobs, and an S3-compatible store for files, which
 * stay in memory when none is configured.
 *
 * `database` is an open, migrated database to use instead of `SQLITE_PATH`.
 * `DATABASE_URL` needs one, because connecting is asynchronous; see
 * `openNodeRuntime`.
 */
export function buildNodeRuntime(env: Env = process.env, database?: SqlClient, platform: Platform = PLAIN_NODE): NodeRuntime {
  const config = loadConfig(env, platform);
  if (config.remoteDatabase && !database) throw new Error("DATABASE_URL is set; open the runtime with openNodeRuntime");

  const sql = database ?? createSqliteClient(config.sqlitePath, MIGRATIONS);

  const s3 = config.objectStore && new S3Client(config.objectStore);
  const storage = s3 ? new S3FileStorage(s3) : new MemoryFileStorage();

  const kv = new SqlKeyValue(sql);
  const extractionQueue = new SqlJobQueue<ExtractionMessage | VerificationMessage | BackfillMessage>(sql, "extraction", { maxAttempts: EXTRACTION_MAX_ATTEMPTS });
  const thumbnailQueue = new SqlJobQueue<ThumbnailMessage>(sql, "thumbnail");

  const secret = config.internalApiSecret;
  const grants = secret ? new RunGrantCodec(secret) : null;
  const jobs = new SqlJobStore(sql);
  const launcher = config.containerLauncher !== "none" && grants
    ? config.containerLauncher.create({ environments: new RunEnvironments({ grants, callbackUrl: config.containerCallbackUrl }), storage, phaseOf: (jobId) => phaseOf(jobs, jobId, Date.now()) })
    : null;

  const deps: Deps = {
    metadata: new SqlMetadataStore(sql),
    versions: new SqlVersionStore(sql),
    writes: new SqlAtomicWrites(sql),
    storage,
    uploadSessions: new KeyValueUploadSessionStore(kv),
    // No presigned uploads without an object store that can sign URLs; the
    // create-session route reports the feature off, as it does on a Cloudflare
    // deployment without R2 S3 credentials.
    presignedUrls: s3 && new S3PresignedUrlGenerator(s3),
    jobs,
    ttlSeconds: config.assetTtlSeconds,
    baseUrl: config.baseUrl,
    projects: new SqlProjectStore(sql),
    extractionQueue,
    verificationQueue: extractionQueue,
    backfillQueue: extractionQueue,
    integrityBackfills: new SqlIntegrityBackfillStore(sql),
    thumbnailQueue,
    storageUsage: new SqlStorageUsageStore(sql),
    pendingCleanup: new SqlCleanupPendingStore(sql),
    blobRefs: new SqlBlobRefStore(sql),
    anonymousUploadEnabled: config.anonymousUploadEnabled,
    siteHostSuffix: config.siteHostSuffix,
    siteHosts: new SqlSiteHostStore(sql),
    // Custom domains (ADR-013 B5). The same DNS-over-HTTPS resolver the Worker
    // uses — `node:dns` would work here and nowhere else.
    dns: new DohDnsResolver(config.siteDnsResolverUrl),
    // Always the no-op: this runtime has no certificate API of its own, so the
    // operator terminates TLS for a customer's hostname at whatever sits in
    // front of the process, and the verified hostname is live at once.
    customHostnames: new NoopProvisioner(
      config.siteFallbackOrigin || apexHost(config.baseUrl) || "",
    ),
    siteFallbackOrigin: config.siteFallbackOrigin,
    cache: kv,
    sessions: new KeyValueSessionStore(kv),
    sessionTtlSeconds: SESSION_TTL_SECONDS,
    internalApiSecret: config.internalApiSecret,
    signingSecret: config.signingSecret,
    credentialedOrigins: config.credentialedOrigins,
    archives: createArchiveCache(),
    compat: new SqlCompatStore(sql),
    compatApiHost: config.compatApiHost,
    compatObjectsHost: config.compatObjectsHost,
    compatSignedPathPrefix: config.compatSignedPathPrefix,
    serviceAuthorizer: serviceAuthorizer(config.tenancy),
    auth: {
      issuer: config.oidcIssuerUrl,
      audience: config.oidcAudience,
      jwksCache: kv,
    },
    tenancy: buildTenancy(config.tenancy, { sql, kv }),
    containers: launcher ?? new UnavailableContainerLauncher(storage),
    extractionStuckThresholdMs: config.extractionStuckThresholdSeconds * 1000,
    limits: { subrequestBudget: CLEANUP_SUBREQUEST_BUDGET },
    backfillSettings: config.backfill,
    deliveryTokens: config.deliveryTokenKeys
      ? new WebCryptoDeliveryTokenCodec(config.deliveryTokenKeys)
      : null,
  };

  const objectGateway = launcher && s3 && grants && secret
    ? new ObjectGateway({
      client: s3,
      grants,
      runs: new RunLookup(deps),
      secret,
      overTls: config.containerCallbackUrl.startsWith("https:"),
    })
    : null;

  return { config, deps, extractionQueue, thumbnailQueue, kv, objectGateway, thumbnailThread: new ThumbnailThread(), sweepContainers: async () => launcher?.sweep(), addressesOfJobs: async () => (await launcher?.addressesOfJobs()) ?? null };
}

/**
 * `buildNodeRuntime` for every configuration, `DATABASE_URL` included.
 *
 * @param waitMs How long to wait for a database that is still starting, as it is
 * when both machines are new.
 */
export async function openNodeRuntime(env: Env = process.env, platform: Platform = PLAIN_NODE, waitMs = 0): Promise<NodeRuntime> {
  const { remoteDatabase } = loadConfig(env, platform);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return buildNodeRuntime(env, remoteDatabase ? await openLibsqlClient(remoteDatabase, MIGRATIONS) : undefined, platform);
    } catch (e) {
      if (!(e instanceof DatabaseUnavailable) || Date.now() >= deadline) throw e;
      console.warn(`Waiting: ${e.message}`);
      await sleep(DATABASE_RETRY_MS);
    }
  }
}
