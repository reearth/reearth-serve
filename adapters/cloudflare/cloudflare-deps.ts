import type { Deps } from "../../core/types";
import { R2FileStorage } from "./storage";
import {
  SqlJobStore, SqlProjectStore,
  SqlStorageUsageStore,
  SqlCleanupPendingStore,
} from "../sql/stores";
import { R2PresignedUrlGenerator } from "./presigned";
import { parseServiceClients } from "../../core/auth/service-clients";
import { buildTenancy, parseTenancyConfig, serviceAuthorizer } from "../tenancy";
import { CloudflareContainerLauncher, type ObjectStoreCredentials } from "./container";
import { CloudflareKeyValue } from "./kv";
import { KeyValueUploadSessionStore, KeyValueSessionStore } from "../../core/kv/stores";
import { CloudflareJobQueue } from "./queues";
import type { ExtractionMessage } from "../../core/extraction/handler";
import type { VerificationMessage } from "../../core/integrity/verification";
import { DEFAULT_BACKFILL_BATCH_SIZE, type BackfillMessage } from "../../core/integrity/backfill";
import { SqlIntegrityBackfillStore } from "../sql/integrity-backfill";
import { D1SqlClient } from "./sql";
import { buildEventLog } from "../events";
import { buildWebhooks, parseWebhookSettings } from "../webhooks";
import { EventRecorder } from "../sql/events";
import { recordingStores } from "../sql/recording-stores";
import { parseErasureSecret } from "../../core/event/operator-auth";
import { MIN_LIVE_DAYS_ON_D1, parseEventRetention } from "../../core/event/settings";
import type { WebhookWake } from "../../core/webhook/deliver";
import { DohAddressResolver } from "../doh/addresses";
import { CloudflareWebhookTransport } from "./webhook-transport";
import { parseOriginalVersions } from "../../core/asset/original-versions";
import { SqlOriginalVersionStore } from "../sql/original-versions";
import { SqlRequestLimits } from "../sql/request-limits";
import { SqlThumbnailRows } from "../sql/thumbnails";
import { ISOLATE_INLINE_LIMITS } from "../../core/thumbnail/port";
import { SqlUsageLedger } from "../sql/usage";
import { parseStorageQuotas } from "../../core/usage/quota";
import { SqlCompatStore } from "../sql/compat";
import { SqlBlobRefStore } from "../sql/blob-refs";
import { DohDnsResolver } from "../doh/dns";
import { MIN_GRANT_SECRET_LENGTH } from "../../core/container/grant";
import { CloudflareCustomHostnames } from "./custom-hostnames";
import { NoopProvisioner, type CustomHostnameProvisioner } from "../../core/site/provisioner";
import { apexHost } from "../../core/site/middleware";
import { parseCredentialedOrigins } from "../../core/file/cors";
import { parseCompatHosts } from "../../core/compat/hosts";
import { parseS3Settings } from "../../core/compat/s3/settings";
import { parseSignedPathPrefix } from "../../core/compat/gcs/signed-url";
import { compatApiOrigin } from "../../core/compat/handler";
import { parseNoticeConfig } from "../../core/compat/notice-config";
import { parseUpstreams } from "../../core/compat/upstream";
import { upstreamsOf } from "../../core/compat/upstream-client";
import { rawFetch } from "./raw-fetch";
import { checkSiteIsolation, PUBLIC_SUFFIX_OVERRIDE_NOTICE } from "../../core/site/isolation";
import { anonymousUploadEnabled } from "../../core/auth/anonymous-upload";
import { WebCryptoDeliveryTokenCodec } from "../webcrypto/delivery-token";
import { usableSigningSecret } from "../../core/access/signing-secret";
import { parseDeliveryTokenKeys, type DeliveryTokenCodec } from "../../core/access/token";
import type { ArchiveCache } from "../../core/archive";
import { parseRequestLog } from "../../core/request-log/log";
import { portsFor } from "../measured";
import { needsArchiveIndex, parseArchiveSettings } from "../../core/asset/archive-settings";

// Anonymous sessions are identity, not content — they must outlive the
// demo asset TTL. A large multipart upload can take many hours between the
// session-stamped create call and the complete call; if the session
// expired in between, the completer would be treated as a different user
// and the upload would 404 at the ownership check.
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const DEFAULT_STUCK_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours

// Workers scheduled invocations cap around 1000 subrequests per run; the cron
// spends ~70% of that on the cleanup loop and leaves the rest for retriggers.
const CLEANUP_SUBREQUEST_BUDGET = 700;

/** Keys one S3 DeleteObjects may delete: each costs about 14 of an invocation's ~1000 subrequests. */
const S3_DELETES_PER_REQUEST = 50;

/**
 * A request has 30 seconds of processor time by default. MD5, CRC32C and a
 * checksum the client asked for take about 16 of them for 2 GiB on a fast core.
 */
const HASHED_BYTES_PER_REQUEST = 2 * 1024 * 1024 * 1024;

/** R2 takes at most 5 MiB less than 5 GiB in one put, which is how a finished upload is written. */
const STORED_BYTES_PER_REQUEST = (5 * 1024 - 5) * 1024 * 1024;

/** An import's MD5 and CRC32C run on the CPU time of one scheduled invocation. */
const MAX_IMPORT_BYTES = 1024 * 1024 * 1024;

/**
 * Cloudflare composition root: the one place that turns Workers bindings into
 * the provider-independent `Deps` the app and the queue/cron handlers run on
 * (ADR-012 §1). Called once per invocation from `runtime/cloudflare/index.ts`.
 */
let overrideLogged = false;

export function buildDeps(env: Env, archives: ArchiveCache): Deps {
  // A Worker has no start, so a misconfiguration fails every invocation instead.
  if (checkSiteIsolation(env).publicSuffixOverride && !overrideLogged) {
    overrideLogged = true;
    console.warn(PUBLIC_SUFFIX_OVERRIDE_NOTICE);
  }
  const objectStore = r2Credentials(env);
  const tenancyConfig = parseTenancyConfig(env);
  const serviceClients = parseServiceClients(env);
  const archiveSettings = parseArchiveSettings(env);
  const quotas = parseStorageQuotas(env);
  const compatHosts = parseCompatHosts({ api: env.COMPAT_GCS_HOST, objects: env.COMPAT_OBJECTS_HOST, s3: env.COMPAT_S3_HOST }, { baseUrl: env.BASE_URL, siteHostSuffix: env.SITE_HOST_SUFFIX });
  const compatS3 = parseS3Settings(compatHosts.s3, { region: env.COMPAT_S3_REGION, secretKeys: env.COMPAT_SECRET_KEYS });
  const upstreams = parseUpstreams(env.COMPAT_UPSTREAMS);
  const ports = portsFor(parseRequestLog(env.REQUEST_LOG));
  // One KeyValue per invocation, shared by every store that only needs
  // "JSON blob under a key with a TTL" (ADR-012 §2).
  const kv = ports.keyValue(new CloudflareKeyValue(env.KV));
  // One SqlClient per invocation; every repository speaks the port, not D1 (ADR-012 §3).
  const sql = ports.sql(new D1SqlClient(env.DB));
  // Extraction, hash verification and the hash backfill share one queue and
  // one consumer (core/extraction/handler.ts tells them apart by `kind`).
  const containerJobs = env.EXTRACTION_QUEUE
    ? ports.queue(new CloudflareJobQueue<ExtractionMessage | VerificationMessage | BackfillMessage>(env.EXTRACTION_QUEUE))
    : null;

  const blobStorageEnabled = env.BLOB_STORAGE_ENABLED === "true";
  const storage = ports.storage(new R2FileStorage(env.STORAGE));
  const containers = new CloudflareContainerLauncher({
    archiveExtractor: env.ARCHIVE_EXTRACTOR ?? null,
    thumbnailGenerator: env.THUMBNAIL_GENERATOR ?? null,
    baseUrl: env.BASE_URL,
    objectStore,
    scopedCredentials: env.R2_SCOPED_CREDENTIALS,
    internalApiSecret: env.INTERNAL_API_SECRET ?? null,
    storage,
    archiveIndex: needsArchiveIndex(archiveSettings),
  });
  const webhookQueue = env.WEBHOOK_QUEUE ? ports.queue(new CloudflareJobQueue<WebhookWake>(env.WEBHOOK_QUEUE)) : null;
  const webhookSettings = parseWebhookSettings(env);
  const recorder = new EventRecorder(sql, {
    webhooks: webhookSettings !== null,
    wake: async () => { await webhookQueue?.send({ kind: "webhook-wake" }); },
  });
  const originalVersions = parseOriginalVersions(env.ORIGINAL_VERSIONS);
  const stores = recordingStores(sql, recorder, { assignOriginals: originalVersions === "on", quotas });

  return {
    ...stores,
    eventLog: buildEventLog(sql, parseEventRetention(env, MIN_LIVE_DAYS_ON_D1), parseErasureSecret(env)),
    webhooks: buildWebhooks(webhookSettings, {
      sql, events: recorder, siteHosts: stores.siteHosts,
      hosts: {
        baseUrl: env.BASE_URL, siteHostSuffix: env.SITE_HOST_SUFFIX, siteFallbackOrigin: env.SITE_FALLBACK_ORIGIN,
        compatApiHost: compatHosts.api, compatObjectsHost: compatHosts.objects, compatS3,
      },
      transport: (allowed) => new CloudflareWebhookTransport(new DohAddressResolver(env.SITE_DNS_RESOLVER_URL || undefined), allowed),
      // Without the queue only the schedule sends, a bounded number each time.
      wake: webhookQueue ?? { send: async () => {} },
    }),
    storage,
    uploadSessions: new KeyValueUploadSessionStore(kv),
    presignedUrls: objectStore ? ports.uploads(new R2PresignedUrlGenerator(objectStore)) : null,
    jobs: new SqlJobStore(sql),
    ttlSeconds: parseInt(env.ASSET_TTL_SECONDS, 10) || 3600,
    baseUrl: env.BASE_URL,
    projects: new SqlProjectStore(sql),
    extractionQueue: containerJobs,
    verificationQueue: containerJobs,
    backfillQueue: containerJobs,
    integrityBackfills: new SqlIntegrityBackfillStore(sql),
    thumbnailQueue: env.THUMBNAIL_QUEUE ? ports.queue(new CloudflareJobQueue(env.THUMBNAIL_QUEUE)) : null,
    thumbnails: {
      generators: { inline: ISOLATE_INLINE_LIMITS, container: containers.thumbnailGeneratorAvailable },
      rows: new SqlThumbnailRows(sql),
    },
    requestLimits: new SqlRequestLimits(sql),
    storageUsage: new SqlStorageUsageStore(sql, quotas),
    pendingCleanup: new SqlCleanupPendingStore(sql),
    blobRefs: new SqlBlobRefStore(sql, quotas),
    // Both flags are wrangler secrets, not [vars], so a deploy never resets
    // them and `wrangler secret list` shows what is on (see wrangler.toml).
    anonymousUploadEnabled: anonymousUploadEnabled(env),
    blobStorageEnabled,
    // Site hosts (ADR-013 B1). Off until the zone carries the wildcard DNS
    // record and a certificate for the suffix; see wrangler.toml.
    siteHostSuffix: env.SITE_HOST_SUFFIX || undefined,
    // Named sites (ADR-013 B2). The table is always wired up: reading and
    // listing names works even where the suffix is unset, so enabling the
    // feature later does not lose rows.
    // Custom domains (ADR-013 B5). DNS-over-HTTPS rather than a Cloudflare
    // binding, so the identical resolver runs on Node.
    dns: new DohDnsResolver(env.SITE_DNS_RESOLVER_URL || undefined),
    customHostnames: customHostnames(env),
    siteFallbackOrigin: env.SITE_FALLBACK_ORIGIN || undefined,
    cache: kv,
    // Password-protected sites (ADR-013 B7): the key their auth cookie is
    // signed with. Delivery tokens have their own ring (ADR-014 §4).
    // A wrangler secret, not a [vars] entry — `wrangler secret put
    // SIGNING_SECRET`. Unset or under 32
    // characters ⇒ protected assets answer 503 and the PATCH that
    // would protect one is refused, rather than minting cookies nobody can
    // verify.
    signingSecret: usableSigningSecret(env.SIGNING_SECRET),
    credentialedOrigins: parseCredentialedOrigins(env.CREDENTIALED_ORIGINS),
    archives,
    compat: new SqlCompatStore(sql, quotas),
    compatApiHost: compatHosts.api,
    compatS3: compatS3 && { ...compatS3, deletesPerRequest: S3_DELETES_PER_REQUEST },
    compatUpstreams: upstreams && upstreamsOf(upstreams, rawFetch, MAX_IMPORT_BYTES),
    compatNotice: parseNoticeConfig({ notice: env.COMPAT_ARCHIVE_NOTICE, key: env.COMPAT_NOTICE_KEY }, compatApiOrigin(compatHosts.api, env.BASE_URL)),
    compatObjectsHost: compatHosts.objects,
    compatSignedPathPrefix: parseSignedPathPrefix(env.COMPAT_SIGNED_PATH_PREFIX),

    sessions: new KeyValueSessionStore(kv),
    sessionTtlSeconds: SESSION_TTL_SECONDS,
    internalApiSecret: env.INTERNAL_API_SECRET,
    auth: {
      issuer: env.OIDC_ISSUER_URL,
      audience: env.OIDC_AUDIENCE,
      jwksCache: kv,
      jwksCacheTtlSeconds: env.JWKS_CACHE_TTL_SECONDS
        ? parseInt(env.JWKS_CACHE_TTL_SECONDS, 10)
        : undefined,
      serviceClients,
    },
    tenancy: buildTenancy(tenancyConfig, { sql, kv }),
    serviceAuthorizer: serviceAuthorizer(tenancyConfig),
    containers,
    extractionStuckThresholdMs:
      parseInt(env.EXTRACTION_STUCK_THRESHOLD_SECONDS || "", 10) * 1000 || DEFAULT_STUCK_THRESHOLD_MS,
    // No container starts with a shorter secret.
    cleanupScheduled: env.CLEANUP_SCHEDULED === "true" && (env.INTERNAL_API_SECRET ?? "").length >= MIN_GRANT_SECRET_LENGTH,
    limits: {
      subrequestBudget: CLEANUP_SUBREQUEST_BUDGET,
      hashedBytesPerRequest: HASHED_BYTES_PER_REQUEST,
      storedBytesPerRequest: STORED_BYTES_PER_REQUEST,
    },
    archiveSettings,
    // Hashing rows stored before ADR-017 (P4). Off unless "true": each run
    // reads a whole object in the extractor container, so turning it on is an
    // operator's decision about capacity. Needs blob storage on: its jobs are
    // unknown to a release from before ADR-017.
    backfillSettings: {
      enabled: blobStorageEnabled && env.INTEGRITY_BACKFILL_ENABLED === "true",
      batchSize: parseInt(env.INTEGRITY_BACKFILL_BATCH_SIZE || "", 10) || DEFAULT_BACKFILL_BATCH_SIZE,
    },
    originalVersions: { mode: originalVersions, store: new SqlOriginalVersionStore(sql, recorder) },
    usageLedger: new SqlUsageLedger(sql),
    deliveryTokens: codecForIsolate(env.DELIVERY_TOKEN_KEYS),
  };
}

/**
 * Cloudflare for SaaS, but only when the zone is actually set up for it
 * (ADR-013 B5).
 *
 * Both variables or neither: a half-configured provisioner would fail every
 * verification with a 403 from the API, which reads to the customer as "my DNS
 * is wrong". The no-op instead tells them to CNAME at the fallback origin (or
 * the apex) and treats the hostname as live, which is the truth on a
 * deployment that terminates TLS some other way.
 */
function customHostnames(env: Env): CustomHostnameProvisioner {
  if (env.CF_API_TOKEN && env.CF_ZONE_ID) {
    return new CloudflareCustomHostnames({ apiToken: env.CF_API_TOKEN, zoneId: env.CF_ZONE_ID });
  }
  return new NoopProvisioner(env.SITE_FALLBACK_ORIGIN || apexHost(env.BASE_URL ?? "") || "");
}

let isolateCodec: { raw: string; codec: DeliveryTokenCodec } | null = null;

function codecForIsolate(raw: string | undefined): DeliveryTokenCodec | null {
  if (!raw) return null;
  if (isolateCodec?.raw !== raw) {
    isolateCodec = { raw, codec: new WebCryptoDeliveryTokenCodec(parseDeliveryTokenKeys(raw)) };
  }
  return isolateCodec.codec;
}

function r2Credentials(env: Env): ObjectStoreCredentials | null {
  if (!env.R2_S3_ENDPOINT || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) return null;
  return {
    endpoint: env.R2_S3_ENDPOINT,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    bucket: env.R2_BUCKET_NAME || "reearth-serve",
  };
}
