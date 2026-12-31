import type { AtomicWrites, FileStorage, MetadataStore, VersionStore, UploadSessionStore, PresignedUrlGenerator } from "./asset/repository";
import type { OriginalVersions } from "./asset/original-versions";
import type { JobStore } from "./job/repository";
import type { JobType } from "./job/model";
import type { AuthUser, VerifiedCaller } from "./auth/types";
import type { AuthConfig } from "./auth/middleware";
import type { ProjectStore } from "./project/repository";
import type { Tenancy, TenantScope } from "./tenancy/port";
import type { SessionStore } from "./session/repository";
import type { RunGrant } from "./container/grant";
import type { ContainerLauncher } from "./container/port";
import type { StorageUsageStore } from "./asset/repository";
import type { UsageLedger } from "./usage/reconcile";
import type { CleanupPendingStore } from "./cleanup/repository";
import type { BlobRefStore } from "./blob/repository";
import type { JobQueue } from "./queue/port";
import type { KeyValue } from "./kv/port";
import type { SiteHostStore } from "./site/repository";
import type { DnsResolver } from "./site/dns";
import type { CustomHostnameProvisioner } from "./site/provisioner";
import type { ExtractionMessage } from "./extraction/handler";
import type { ThumbnailMessage } from "./thumbnail/queue";
import type { ThumbnailGenerators, ThumbnailRows } from "./thumbnail/port";
import type { RequestLimits } from "./limits/port";
import type { BearerVerifier } from "./access/restricted";
import type { VerificationMessage } from "./integrity/verification";
import type { BackfillMessage, BackfillSettings } from "./integrity/backfill";
import type { IntegrityBackfillStore } from "./integrity/repository";
import type { DeliveryTokenCodec } from "./access/token";
import type { ArchiveCache } from "./archive";
import type { ArchiveSettings } from "./asset/archive-settings";
import type { CompatStore } from "./compat/repository";
import type { MountedEntry } from "./compat/mounts";
import type { CompatS3Config } from "./compat/s3/app";
import type { Upstreams } from "./compat/upstream";
import type { NoticeConfig } from "./compat/notice-config";
import type { Authorizer } from "./auth/authorizer";
import type { EventLog } from "./event/log";
import type { Actor } from "./event/model";
import type { RecordingStores } from "./event/recording";
import type { WebhookDeps } from "./webhook/deliver";

/**
 * Dependencies that route handlers read off the request context.
 *
 * These are request-independent objects; they live on the Hono context only
 * because that is how handlers reach them.
 */
export type ContextDeps = {
  metadata: MetadataStore;
  versions: VersionStore;
  /** Multi-row writes that must land together (upload, job status). */
  writes: AtomicWrites;
  storage: FileStorage;
  uploadSessions: UploadSessionStore;
  presignedUrls: PresignedUrlGenerator | null;
  jobs: JobStore;
  ttlSeconds: number;
  baseUrl: string;
  projects: ProjectStore;
  extractionQueue: JobQueue<ExtractionMessage> | null;
  thumbnailQueue: JobQueue<ThumbnailMessage> | null;
  /**
   * Hash verification runs (ADR-017 §2). The same queue as `extractionQueue`
   * on both runtimes — the runs share its container and consumer, which tells
   * them apart by `kind` — typed separately so neither producer can send the
   * other's message.
   */
  verificationQueue: JobQueue<VerificationMessage> | null;
  /**
   * SHA-256 backfill runs for rows stored before ADR-017 (P4). The same queue
   * again, typed on its own like `verificationQueue`.
   */
  backfillQueue: JobQueue<BackfillMessage> | null;
  /** Selection and the conditional write of the backfill (ADR-017 P4). */
  integrityBackfills: IntegrityBackfillStore;
  thumbnails: { generators: ThumbnailGenerators; rows: ThumbnailRows };
  requestLimits: RequestLimits;
  storageUsage: StorageUsageStore;
  pendingCleanup: CleanupPendingStore;
  /**
   * Keeps work going after the answer to a request. The work must not reject,
   * and must be work that a later run repeats when it is cut off, or that does
   * no harm undone. Where a runtime has no such means, the request waits for it.
   */
  afterAnswer?: (work: Promise<void>) => void;
  /** The ledger of stored originals (ADR-017 §3, §5): reservations, references and the sweep. */
  blobRefs: BlobRefStore;
  anonymousUploadEnabled: boolean;
  /**
   * `BLOB_STORAGE_ENABLED`: whether uploads may be stored by hash, and whether
   * jobs that hash stored objects are created (ADR-017, Rollout). Off, nothing
   * is written that a release from before ADR-017 cannot read or run. What is
   * stored by hash already is served, deleted and swept either way.
   */
  blobStorageEnabled: boolean;
  /**
   * `SITE_HOST_SUFFIX` — the wildcard suffix site hosts live under, e.g.
   * `.serve.example.com` (ADR-013 B1). Undefined ⇒ site hosts are off and
   * upload responses carry no `siteUrl`.
   */
  siteHostSuffix: string | undefined;
  /** Named sites: the `site_hosts` table (ADR-013 B2). */
  siteHosts: SiteHostStore;
  /**
   * TXT lookups for custom-domain verification (ADR-013 B5). DNS-over-HTTPS on
   * both runtimes (`adapters/doh/dns.ts`), so `core/` needs no resolver of its
   * own and the Worker and the Node process behave identically.
   */
  dns: DnsResolver;
  /**
   * Certificates for custom domains (ADR-013 B5). Cloudflare for SaaS where
   * `CF_API_TOKEN` and `CF_ZONE_ID` are configured, `NoopProvisioner`
   * everywhere else — including the whole Node runtime, where the operator
   * terminates TLS themselves.
   */
  customHostnames: CustomHostnameProvisioner;
  /**
   * `SITE_FALLBACK_ORIGIN` — what a customer CNAMEs their domain at (ADR-013
   * B5). Undefined ⇒ the apex host of `baseUrl`.
   */
  siteFallbackOrigin: string | undefined;
  /**
   * General-purpose short-lived cache over the `KeyValue` port (ADR-012 §2).
   * Today it holds site-host resolutions (`host:{hostname}`, 60 s) so a page
   * view on a named site is not a database read. Everything in it must be
   * reconstructible from the source of truth: entries expire, and a provider
   * may evict one at any time.
   */
  cache: KeyValue;
  /**
   * `SIGNING_SECRET` — the HMAC key the viewer-authentication cookie is signed
   * with (ADR-013 B7). Delivery tokens have their own keys, so the two
   * rotate apart (ADR-014 §4, alternative H).
   *
   * Undefined ⇒ protected assets fail closed: serving them `503` is the only
   * safe answer, because no cookie could be minted or trusted, and handing the
   * bytes out anyway would silently unprotect every protected asset the moment
   * the secret went missing from an environment.
   */
  signingSecret: string | undefined;
  /**
   * `CREDENTIALED_ORIGINS`, parsed: exact origins, besides Serve's own, that a
   * cookie-authorized file read answers with credentialed CORS (ADR-013 B7).
   */
  credentialedOrigins: readonly string[];
  archives: ArchiveCache;
  archiveSettings: ArchiveSettings;
  /**
   * Signs and verifies delivery tokens (ADR-014 §4). Null when
   * `DELIVERY_TOKEN_KEYS` is unset: the mint route answers `501` and a token
   * on a read counts as absent.
   */
  deliveryTokens: DeliveryTokenCodec | null;
  eventLog: EventLog;
  /** Null until `WEBHOOK_SECRET_KEYS` is set. */
  webhooks: WebhookDeps | null;
  /** Buckets, bindings and credentials of the storage compatibility layer (ADR-019). */
  compat: CompatStore;
  compatApiHost: string | undefined;
  /** The S3 API of the compatibility layer. Null when `COMPAT_S3_HOST` is unset. */
  compatS3: CompatS3Config | null;
  /** Read-only stores a compat bucket may fall back to. Null when `COMPAT_UPSTREAMS` is unset. */
  compatUpstreams: Upstreams | null;
};

/**
 * Runtime quotas that differ per provider.
 *
 * Cloudflare caps a scheduled invocation at ~1000 subrequests; a Node process
 * has no such cap. The cron reads the number from here instead of hardcoding
 * Cloudflare's (ADR-012 §2).
 */
export type Limits = {
  /** Storage/database calls one scheduled invocation may spend. */
  subrequestBudget: number;
  /** Bytes one request may hash, where its processor time is limited. */
  hashedBytesPerRequest?: number;
  /** Bytes one write to the storage may hold, where it takes no larger object in one request. */
  storedBytesPerRequest?: number;
};

/**
 * A composition root (`adapters/cloudflare/cloudflare-deps.ts` on Cloudflare) builds this
 * from provider bindings; nothing below this type knows which cloud it runs
 * on. See ADR-012 §1.
 */
export type Deps = ContextDeps & {
  sessions: SessionStore;
  sessionTtlSeconds: number;
  /** Shared secret guarding /api/internal/*. Undefined ⇒ the routes 503. */
  internalApiSecret: string | undefined;
  auth: AuthConfig;
  tenancy: Tenancy;
  containers: ContainerLauncher;
  /** How long an extraction job may sit untouched before the cron retriggers it. */
  extractionStuckThresholdMs: number;
  /** `CLEANUP_SCHEDULED`: the operator says that something runs the cleanup regularly, which the server cannot see. */
  cleanupScheduled: boolean;
  limits: Limits;
  usageLedger: UsageLedger;
  compatObjectsHost: string | undefined;
  compatSignedPathPrefix: string | null;
  /** Null when `COMPAT_ARCHIVE_NOTICE` is unset. */
  compatNotice: NoticeConfig | null;
  serviceAuthorizer: Authorizer;
  /**
   * `INTEGRITY_BACKFILL_ENABLED` / `INTEGRITY_BACKFILL_BATCH_SIZE`: whether the
   * cleanup cron hashes rows stored before ADR-017, and how many such jobs may
   * be open at once (ADR-017 P4).
   */
  backfillSettings: BackfillSettings;
  /** The recording stores for a known caller. The ones above record the system as the actor. */
  recordAs(actor: Actor): RecordingStores;
  /** `ORIGINAL_VERSIONS`, and the cron's access to the rows it changes (ADR-005). */
  originalVersions: OriginalVersions;
};

export type DeliveryHost = "apex" | "site" | "objects";

export type AppEnv = {
  /** Set by the public objects host alone, for a key inside a mounted archive (ADR-019 §6). */
  Bindings: { mountedEntry?: MountedEntry | null };
  Variables: ContextDeps & {
    bodyBytes?: number;
    /** The types of jobs that this server starts again by itself. */
    restartedTypes: ReadonlySet<JobType>;
    caller: VerifiedCaller | null;
    directory: Tenancy;
    user: AuthUser | null;
    tenancy: TenantScope;
    /** The caller's anonymous session. Null without one, and always null for a signed-in caller. */
    sessionId: string | null;
    /** The session that owns what this request uploads: the caller's, or a new one. Null for a signed-in caller. */
    startSession: () => Promise<string | null>;
    deliveryHost: DeliveryHost;
    /**
     * Verifies an OIDC bearer for a `restricted` file read (ADR-014 §5). Null
     * when no issuer is configured, and always null on a site host, which
     * accepts no bearer.
     */
    bearerVerifier: BearerVerifier | null;
    /** Internal routes only: what the calling container may do. Unset for the shared secret. */
    runGrant?: RunGrant;
  };
};
