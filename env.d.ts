interface Env {
  STORAGE: R2Bucket;
  KV: KVNamespace;
  DB: D1Database;
  ASSET_TTL_SECONDS: string;
  BASE_URL: string;
  // Presigned URL upload (production only — not available in local dev)
  R2_S3_ENDPOINT?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET_NAME?: string;
  // "true" gives each run of the archive extractor temporary R2 credentials for
  // its own objects (ADR-012, Container credentials). Unset or "false": the key
  // above. With any other value no such run starts.
  R2_SCOPED_CREDENTIALS?: string;
  // OIDC authentication. Only issuer + audience are needed server-side: the
  // Worker verifies inbound JWTs (issuer match + JWKS signature + optional
  // audience) and never initiates an OAuth flow itself, so there is no
  // client ID here. The CLI's login flow has its own client ID via
  // REEARTH_SERVE_CLIENT_ID / `reearth-serve config set clientId`.
  OIDC_ISSUER_URL?: string;
  OIDC_AUDIENCE?: string;
  // Programs that may sign in with a token of their own (ADR-016 decision 11):
  // {"<client id>":{"sub":"<subject>","workspaces":["<id>"],"role":"viewer"}}.
  // Not a secret. Needs both settings above.
  SERVICE_CLIENTS?: string;
  // JWKS cache TTL (default: 3600s)
  JWKS_CACHE_TTL_SECONDS?: string;
  // Authorization
  CERBOS_ENDPOINT?: string;
  EXTERNAL_DIRECTORY_URL?: string;
  // Old name of EXTERNAL_DIRECTORY_URL
  ACCOUNTS_URL?: string;
  REQUIRE_EXTERNAL_DIRECTORY?: string;
  // Comma-separated workspace ids to admit from the external directory.
  ADMITTED_WORKSPACES?: string;
  // Logs each authorization decision that takes at least this many milliseconds
  // (ADR-016). Unset logs none, "0" logs all.
  AUTHORIZATION_SLOW_LOG_MS?: string;
  // "true" writes one log line per request, in numbers and fixed words (ADR-022).
  // Unset logs none.
  REQUEST_LOG?: string;
  // Shared secret for /api/internal/* (container ↔ worker callbacks).
  // Required in production; without it the internal API rejects every request.
  INTERNAL_API_SECRET?: string;
  // HMAC key for the viewer-authentication cookie of password-protected sites
  // (ADR-013 B7), and the secret ADR-014 §4 reserves for signed URLs. A
  // wrangler secret. Unset ⇒ protected assets answer 503 and protecting one is
  // refused.
  SIGNING_SECRET?: string;
  // Comma-separated exact origins (besides Serve's own) whose pages may read a
  // password-protected file with the visitor's cookie, e.g.
  // "https://viewer.example.com". A path, a wildcard or "null" fails at start.
  CREDENTIALED_ORIGINS?: string;
  // Extraction settings
  EXTRACTION_STUCK_THRESHOLD_SECONDS?: string;
  // "true" where a cron trigger runs the cleanup. Failed jobs then say whether they start again.
  CLEANUP_SCHEDULED?: string;
  // "true" stores uploads by hash (ADR-017, Rollout). Unset: off, and a
  // rollback to a release from before ADR-017 is safe.
  BLOB_STORAGE_ENABLED?: string;
  // Reading archives beyond the limits ADR-018 accepts, each off unless "true"
  // (core/asset/archive-settings.ts).
  SERVE_ALL_ARCHIVES_ON_ARRIVAL?: string;
  SERVE_MISSED_ENTRIES_FROM_ORIGINAL?: string;
  ACCEPT_MORE_ARCHIVE_FORMATS?: string;
  // SHA-256 backfill of rows stored before ADR-017 (P4): "true" turns it on,
  // together with BLOB_STORAGE_ENABLED;
  // the batch size caps how many backfill jobs are open at once (default 2).
  INTEGRITY_BACKFILL_ENABLED?: string;
  INTEGRITY_BACKFILL_BATCH_SIZE?: string;
  // The bearer token of POST /api/internal/events/erasures (ADR-007 §9). A
  // secret of 32 characters or more; unset, the route answers 503.
  EVENT_ERASURE_SECRET?: string;
  // Event log and webhooks (ADR-007 §9). WEBHOOK_SECRET_KEYS is a secret; unset or unusable, webhooks are off.
  WEBHOOK_SECRET_KEYS?: string;
  WEBHOOK_ALLOWED_INTERNAL_HOSTS?: string;
  WEBHOOK_QUEUE?: Queue;
  EVENT_LIVE_DAYS?: string;
  EVENT_ARCHIVE_DAYS?: string;
  ORIGINAL_VERSIONS?: string;
  // Anonymous (demo-mode) upload: "true" to allow uploads without a token.
  // Unset ⇒ off. On a BASE_URL that is not loopback it also needs
  // ANONYMOUS_UPLOAD_IN_PRODUCTION="true", or everything but the UI pages
  // fails. Both are wrangler secrets. Set ANONYMOUS_UPLOAD_IN_PRODUCTION first
  // to turn it on; delete ANONYMOUS_UPLOAD_ENABLED first to turn it off.
  ANONYMOUS_UPLOAD_ENABLED?: string;
  ANONYMOUS_UPLOAD_IN_PRODUCTION?: string;
  // Wildcard suffix that per-asset site hosts live under, e.g.
  // ".sites.example.net" (ADR-013 B1). Unset ⇒ site hosts are off.
  SITE_HOST_SUFFIX?: string;
  // Required with SITE_HOST_SUFFIX: the registrable domain the site hosts live
  // under, e.g. "example.net". The Worker refuses to serve when the suffix is
  // not under it or when BASE_URL's host is (ADR-013 B1).
  SITE_REGISTRABLE_DOMAIN?: string;
  // "true" skips that check, for a domain on the Public Suffix List. Logged.
  SITE_DOMAIN_IS_PUBLIC_SUFFIX?: string;
  // Custom domains (ADR-013 B5).
  // Cloudflare for SaaS credentials. Both or neither: with both, verified
  // custom hostnames are registered on the zone and get a DV certificate;
  // with neither, the no-op provisioner just tells the customer to CNAME at
  // the fallback origin and treats the hostname as live. Wrangler secrets.
  CF_API_TOKEN?: string;
  CF_ZONE_ID?: string;
  // What a customer CNAMEs their domain at. Cloudflare for SaaS issues a
  // per-zone fallback origin; unset ⇒ the host of BASE_URL.
  SITE_FALLBACK_ORIGIN?: string;
  // DNS-over-HTTPS endpoint for the TXT verification lookup.
  // Default: https://cloudflare-dns.com/dns-query
  SITE_DNS_RESOLVER_URL?: string;
  // Delivery token key ring (ADR-014 §4), a wrangler secret:
  // {"active":"<kid>","keys":{"<kid>":"<base64 secret>"}}. Unset ⇒ tokens are off.
  DELIVERY_TOKEN_KEYS?: string;
  // Host the GCS-compatible API answers on (ADR-019), a bare host[:port]. Unset ⇒ compat
  // credentials cannot be issued.
  COMPAT_GCS_HOST?: string;
  COMPAT_OBJECTS_HOST?: string;
  // Host the S3-compatible API answers on (ADR-019), a bare host[:port], and the key ring its
  // access key secrets are sealed under, shaped like DELIVERY_TOKEN_KEYS. Both or neither.
  COMPAT_S3_HOST?: string;
  COMPAT_SECRET_KEYS?: string;
  // Region S3 requests are signed for. Default: us-east-1
  COMPAT_S3_REGION?: string;
  // Path CMS's toPublicUrl prepends to a signed URL (ADR-019 §4), stripped before verifying.
  COMPAT_SIGNED_PATH_PREFIX?: string;
  // Read-only stores compat buckets may fall back to and import from (ADR-019 section 7), a wrangler secret:
  // {"<name>":{"endpoint","region","bucket","accessKeyId","secretAccessKey","projectId"}}. Unset ⇒ no bucket has one.
  COMPAT_UPSTREAMS?: string;
  // Completion notice of mounted archives (ADR-019 section 7): {"url","audience","projectId","bucket","messageType",
  // "metadataKey","idField"}, and the private RSA keys that sign it, {"keys":[<JWK>]}, a wrangler secret. Both or
  // neither, and they need COMPAT_GCS_HOST, which serves the public keys.
  COMPAT_ARCHIVE_NOTICE?: string;
  COMPAT_NOTICE_KEY?: string;
  // Storage quotas in bytes (ADR-004): what one project, one workspace, or all
  // anonymous uploads together may hold. Each is off while unset.
  STORAGE_QUOTA_PROJECT_BYTES?: string;
  STORAGE_QUOTA_WORKSPACE_BYTES?: string;
  STORAGE_QUOTA_ANONYMOUS_BYTES?: string;
  // Cloudflare Containers
  ARCHIVE_EXTRACTOR?: DurableObjectNamespace;
  THUMBNAIL_GENERATOR?: DurableObjectNamespace;
  // Cloudflare Queues
  EXTRACTION_QUEUE?: Queue;
  THUMBNAIL_QUEUE?: Queue;
}
