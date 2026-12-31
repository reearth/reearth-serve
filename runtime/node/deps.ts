import { setTimeout as sleep } from "node:timers/promises";
import type { BlockList } from "node:net";
import type { SqlClient } from "../../core/sql/port";
import type { Deps } from "../../core/types";
import type { ExtractionMessage } from "../../core/extraction/handler";
import type { ThumbnailMessage } from "../../core/thumbnail/queue";
import { needsArchiveIndex } from "../../core/asset/archive-settings";
import type { VerificationMessage } from "../../core/integrity/verification";
import type { BackfillMessage } from "../../core/integrity/backfill";
import { SqlIntegrityBackfillStore } from "../../adapters/sql/integrity-backfill";
import { KeyValueSessionStore, KeyValueUploadSessionStore } from "../../core/kv/stores";
import {
  SqlCleanupPendingStore, SqlJobStore, SqlMetadataStore,
  SqlProjectStore, SqlStorageUsageStore,
} from "../../adapters/sql/stores";
import { buildTenancy, serviceAuthorizer } from "../../adapters/tenancy";
import { buildEventLog } from "../../adapters/events";
import { parseErasureSecret } from "../../core/event/operator-auth";
import { usableSigningSecret } from "../../core/access/signing-secret";
import { buildWebhooks, parseWebhookSettings } from "../../adapters/webhooks";
import { EventRecorder } from "../../adapters/sql/events";
import { recordingStores } from "../../adapters/sql/recording-stores";
import { deliverDue, type DeliveryBudget, type WebhookDeps } from "../../core/webhook/deliver";
import { NodeWebhookTransport, SystemAddressResolver } from "./webhook-transport";
import { WebhookWaker } from "./webhook-waker";
import { SqlOriginalVersionStore } from "../../adapters/sql/original-versions";
import { MAX_DELETES } from "../../core/compat/s3/write";
import { SqlRequestLimits } from "../../adapters/sql/request-limits";
import { SqlThumbnailRows } from "../../adapters/sql/thumbnails";
import { SqlUsageLedger } from "../../adapters/sql/usage";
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
import { inlineLimits, ThumbnailThread } from "./thumbnail/generator";
import { createArchiveCache } from "../../core/archive";
import { upstreamsOf } from "../../core/compat/upstream-client";
import { rawFetch } from "./raw-fetch";
import { portsFor } from "../../adapters/measured";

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

const WEBHOOK_BUDGET: DeliveryBudget = { attempts: 1000, concurrency: 20 };
/** The in-process store holds an imported object in memory. */
const MAX_IMPORT_BYTES = 1024 * 1024 * 1024;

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

  const ports = portsFor(config.requestLog);
  const client = database ?? createSqliteClient(config.sqlitePath, MIGRATIONS);
  const sql = ports.sql(client);

  const s3 = config.objectStore && new S3Client(config.objectStore);

  // These are tables here, and a service of their own elsewhere. A request's log counts them as what they are.
  const kvTable = new SqlKeyValue(client);
  const kv = ports.keyValue(kvTable);
  const extractionQueue = new SqlJobQueue<ExtractionMessage | VerificationMessage | BackfillMessage>(client, "extraction", { maxAttempts: EXTRACTION_MAX_ATTEMPTS });
  const storage = ports.storage(s3 ? new S3FileStorage(s3) : new MemoryFileStorage());
  const thumbnailQueue = new SqlJobQueue<ThumbnailMessage>(client, "thumbnail");
  const containerJobs = ports.queue(extractionQueue);

  const secret = config.internalApiSecret;
  const grants = secret ? new RunGrantCodec(secret) : null;
  const jobs = new SqlJobStore(sql);
  const launcher = config.containerLauncher !== "none" && grants
    ? config.containerLauncher.create({
      environments: new RunEnvironments({ grants, callbackUrl: config.containerCallbackUrl, archiveIndex: needsArchiveIndex(config.archiveSettings) }),
      storage,
      leases: kvTable,
      phaseOf: (jobId) => phaseOf(jobs, jobId, Date.now()),
    })
    : null;

  const waker = new WebhookWaker(async (woken) => { if (webhooks) await deliverDue(webhooks, WEBHOOK_BUDGET, woken); });
  const wakes = ports.queue(waker);
  const webhookSettings = parseWebhookSettings(env);
  const recorder = new EventRecorder(sql, { webhooks: webhookSettings !== null, wake: () => wakes.send({ kind: "webhook-wake" }) });
  const stores = recordingStores(sql, recorder, { assignOriginals: config.originalVersions === "on", quotas: config.storageQuotas });
  const webhooks: WebhookDeps | null = buildWebhooks(webhookSettings, {
    sql, events: recorder, siteHosts: stores.siteHosts, hosts: config,
    transport: (allowed) => new NodeWebhookTransport(new SystemAddressResolver(allowed), allowed), wake: wakes,
  });

  const inline = inlineLimits(config.thumbnailMaxMegapixels);
  const deps: Deps = {
    ...stores,
    eventLog: buildEventLog(sql, config.eventRetention, parseErasureSecret(env)),
    webhooks,
    storage,
    uploadSessions: new KeyValueUploadSessionStore(kv),
    // No presigned uploads without an object store that can sign URLs; the
    // create-session route reports the feature off, as it does on a Cloudflare
    // deployment without R2 S3 credentials.
    presignedUrls: s3 && ports.uploads(new S3PresignedUrlGenerator(s3)),
    jobs,
    ttlSeconds: config.assetTtlSeconds,
    baseUrl: config.baseUrl,
    projects: new SqlProjectStore(sql),
    extractionQueue: containerJobs,
    verificationQueue: containerJobs,
    backfillQueue: containerJobs,
    integrityBackfills: new SqlIntegrityBackfillStore(sql),
    thumbnailQueue: ports.queue(thumbnailQueue),
    thumbnails: {
      generators: { inline, container: launcher?.thumbnailGeneratorAvailable ?? false },
      rows: new SqlThumbnailRows(sql),
    },
    requestLimits: new SqlRequestLimits(sql),
    storageUsage: new SqlStorageUsageStore(sql, config.storageQuotas),
    pendingCleanup: new SqlCleanupPendingStore(sql),
    // The work goes on in the process. What a stop cuts off is still queued, or expires.
    afterAnswer: platform.runsBetweenRequests ? () => {} : undefined,
    blobRefs: new SqlBlobRefStore(sql, config.storageQuotas),
    anonymousUploadEnabled: config.anonymousUploadEnabled,
    blobStorageEnabled: config.blobStorageEnabled,
    siteHostSuffix: config.siteHostSuffix,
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
    signingSecret: usableSigningSecret(config.signingSecret),
    credentialedOrigins: config.credentialedOrigins,
    archives: createArchiveCache(),
    archiveSettings: config.archiveSettings,
    compat: new SqlCompatStore(sql, config.storageQuotas),
    compatApiHost: config.compatApiHost,
    compatS3: config.compatS3 && { ...config.compatS3, deletesPerRequest: MAX_DELETES },
    compatUpstreams: config.compatUpstreams && upstreamsOf(config.compatUpstreams, rawFetch, MAX_IMPORT_BYTES),
    compatNotice: config.compatNotice,
    compatObjectsHost: config.compatObjectsHost,
    compatSignedPathPrefix: config.compatSignedPathPrefix,
    serviceAuthorizer: serviceAuthorizer(config.tenancy),
    auth: {
      issuer: config.oidcIssuerUrl,
      audience: config.oidcAudience,
      jwksCache: kv,
      serviceClients: config.serviceClients,
    },
    tenancy: buildTenancy(config.tenancy, { sql, kv }),
    containers: launcher ?? new UnavailableContainerLauncher(storage),
    extractionStuckThresholdMs: config.extractionStuckThresholdSeconds * 1000,
    cleanupScheduled: config.cleanupScheduled,
    limits: { subrequestBudget: CLEANUP_SUBREQUEST_BUDGET },
    backfillSettings: config.backfill,
    originalVersions: { mode: config.originalVersions, store: new SqlOriginalVersionStore(sql, recorder) },
    usageLedger: new SqlUsageLedger(sql),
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

  return { config, deps, extractionQueue, thumbnailQueue, kv: kvTable, objectGateway, thumbnailThread: new ThumbnailThread({ maxPixels: inline?.maxPixels ?? 0 }), sweepContainers: async () => launcher?.sweep(), addressesOfJobs: async () => (await launcher?.addressesOfJobs()) ?? null };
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
