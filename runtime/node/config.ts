import { parseArchiveSettings, type ArchiveSettings } from "../../core/asset/archive-settings";
import { parseDeliveryTokenKeys, type DeliveryKeyRing } from "../../core/access/token";

/**
 * Environment parsing for the Node runtime, kept separate from the wiring so
 * it can be unit-tested without opening a database or a socket.
 */
import type { LauncherSetup } from "../../adapters/container/launcher";
import { refuseUnknownContainerSettings } from "../../adapters/container/limits";
import { parseLibsqlConfig, type LibsqlConfig } from "../../adapters/libsql/config";
import { parseS3Config, parseS3Location, type S3ClientConfig } from "../../adapters/s3/config";
import { parseTenancyConfig, type TenancyConfig } from "../../adapters/tenancy";
import { parseServiceClients } from "../../core/auth/service-clients";
import type { ServiceClients } from "../../core/auth/types";

import { parseCredentialedOrigins } from "../../core/file/cors";
import { classifyCompatHost, parseCompatHosts, type CompatHostConfig } from "../../core/compat/hosts";
import { parseS3Settings, type S3Settings } from "../../core/compat/s3/settings";
import { parseSignedPathPrefix } from "../../core/compat/gcs/signed-url";
import { compatApiOrigin } from "../../core/compat/handler";
import { parseNoticeConfig, type NoticeConfig } from "../../core/compat/notice-config";
import { parseUpstreams, type UpstreamProfile } from "../../core/compat/upstream";
import { checkSiteIsolation } from "../../core/site/isolation";
import { isApexHost, isSiteHost, normalizeSiteHostSuffix, siteHostLabel } from "../../core/site/middleware";
import { MIN_GRANT_SECRET_LENGTH } from "../../core/container/grant";
import { parseStorageQuotas, type StorageQuotas } from "../../core/usage/quota";
import { anonymousUploadEnabled } from "../../core/auth/anonymous-upload";
import { DEFAULT_BACKFILL_BATCH_SIZE } from "../../core/integrity/backfill";
import { parseEventRetention, type EventRetention } from "../../core/event/settings";
import { parseRequestLog } from "../../core/request-log/log";
import { parseOriginalVersions, type OriginalVersionsMode } from "../../core/asset/original-versions";
import { PLAIN_NODE, type Platform } from "./platform";

/** What starts containers for archives and large images. */
export type ContainerLauncherConfig = "none" | LauncherSetup;

/** What one port answers: clients, or containers and the cron, or everyone. */
export type Side = "public" | "internal" | "both";

export type NodeConfig = {
  port: number;
  baseUrl: string;
  /** Unused when `remoteDatabase` is set. */
  sqlitePath: string;
  /** Parsed `DATABASE_*`. Null keeps the database in `sqlitePath`. */
  remoteDatabase: LibsqlConfig | null;
  internalApiSecret: string | undefined;
  /** `REQUEST_LOG=true`: one log line per request (ADR-022). */
  requestLog: boolean;
  /**
   * `SIGNING_SECRET` — HMAC key for the viewer-authentication cookie of
   * password-protected sites (ADR-013 B7), and the secret ADR-014 §4 reserves
   * for signed URLs. Unset ⇒ protected assets answer 503 and protecting one is
   * refused.
   */
  signingSecret: string | undefined;
  /** `CREDENTIALED_ORIGINS`, parsed; a malformed entry fails `loadConfig`. */
  credentialedOrigins: string[];
  anonymousUploadEnabled: boolean;
  /** `BLOB_STORAGE_ENABLED=true`: uploads may be stored by hash (ADR-017, Rollout). Off by default. */
  blobStorageEnabled: boolean;
  /**
   * Listen on loopback addresses only: anonymous upload is on without
   * `ANONYMOUS_UPLOAD_IN_PRODUCTION=true`. `BASE_URL` alone cannot tell, since
   * unset it defaults to localhost on a public host too.
   */
  loopbackOnly: boolean;
  /** `INTERNAL_PORT`: a port of its own for containers and the cron. */
  internalPort: number | null;
  /**
   * What `port` answers. `SERVE_SIDE` sets it where a server gets one port only,
   * as on Cloud Run: two servers then run, one for each side.
   */
  side: Side;
  /**
   * `HTTP2=true`: speak HTTP/2 without TLS, and nothing else, for a proxy such
   * as Cloud Run's, which limits the size of files over HTTP/1.
   */
  http2: boolean;
  /**
   * `TRUST_PROXY=true`: a reverse proxy in front replaces `X-Forwarded-For`.
   * Otherwise the runtime replaces it before the app runs, with the entry that
   * `trustedProxyHops` counts to, or with the socket address when that is 0.
   */
  trustProxy: boolean;
  /** `TRUSTED_PROXY_HOPS`: how many proxies in front append to `X-Forwarded-For`, whatever a client sends in it. */
  trustedProxyHops: number;
  assetTtlSeconds: number;
  oidcIssuerUrl: string | undefined;
  oidcAudience: string | undefined;
  tenancy: TenancyConfig;
  serviceClients: ServiceClients;
  /**
   * Wildcard suffix per-asset site hosts live under, e.g.
   * `.sites.example.net` or `.localhost:8788` locally (ADR-013 B1). Unset ⇒
   * site hosts are off. Validated (leading dot) when the app is built.
   */
  siteHostSuffix: string | undefined;
  /**
   * `SITE_DOMAIN_IS_PUBLIC_SUFFIX=true` skipped the site-isolation check, which
   * the runtime logs at start. Without it, a suffix on the API's own
   * registrable domain fails `loadConfig` (ADR-013 B1).
   */
  siteDomainIsPublicSuffix: boolean;
  /**
   * Custom domains (ADR-013 B5). `siteDnsResolverUrl` is the DNS-over-HTTPS
   * endpoint the TXT verification is asked of — configurable so an operator
   * can use their own resolver, and so the e2e run can point it at a mock.
   * `siteFallbackOrigin` is what a customer CNAMEs at; unset ⇒ the apex.
   *
   * There is no certificate provisioner on this runtime: TLS for a customer's
   * hostname is terminated by whatever sits in front of the process.
   */
  siteDnsResolverUrl: string | undefined;
  siteFallbackOrigin: string | undefined;
  /** Parsed `OBJECT_STORE_*`. Null keeps files in memory. */
  objectStore: S3ClientConfig | null;
  containerLauncher: ContainerLauncherConfig;
  /**
   * `INTEGRITY_BACKFILL_ENABLED=true`: the cron hashes rows stored before
   * ADR-017, at most `INTEGRITY_BACKFILL_BATCH_SIZE` jobs open at once
   * (ADR-017 P4). Off by default, and without `BLOB_STORAGE_ENABLED`.
   */
  backfill: { enabled: boolean; batchSize: number };
  archiveSettings: ArchiveSettings;
  eventRetention: EventRetention;
  /** `ORIGINAL_VERSIONS`: whether first uploads get a version 0 (ADR-005). Off by default. */
  originalVersions: OriginalVersionsMode;
  /**
   * `CONTAINER_CALLBACK_URL`: where containers reach this server, often a name
   * on a private network. It defaults to `BASE_URL`.
   */
  containerCallbackUrl: string;
  /**
   * `THUMBNAIL_MAX_MEGAPIXELS`: larger images go to a container, or get no
   * thumbnail without one. 0 makes none in this process.
   */
  thumbnailMaxMegapixels: number;
  /** `EXTRACTION_STUCK_THRESHOLD_SECONDS`: how long a job may go without a report before the cron starts it again. */
  extractionStuckThresholdSeconds: number;
  /** `CLEANUP_SCHEDULED`: something calls the cron regularly. Never without the secret that the call needs. */
  cleanupScheduled: boolean;
  /** `STOP_TIMEOUT_SECONDS`: how long requests may go on after SIGTERM. Shorter than what the platform waits before it kills. */
  stopTimeoutSeconds: number;
  deliveryTokenKeys: DeliveryKeyRing | null;
  compatApiHost: string | undefined;
  compatObjectsHost: string | undefined;
  compatSignedPathPrefix: string | null;
  compatS3: S3Settings | null;
  compatUpstreams: ReadonlyMap<string, UpstreamProfile> | null;
  compatNotice: NoticeConfig | null;
  /** `STORAGE_QUOTA_*_BYTES` (ADR-004). */
  storageQuotas: StorageQuotas;
};

const DEFAULT_PORT = 8788;
const DEFAULT_ASSET_TTL_SECONDS = 3600;
/** Docker and Cloud Run wait 10 seconds. */
const DEFAULT_STOP_TIMEOUT_SECONDS = 9;
/** The extractor reports every two minutes. Without a launcher, sooner retries would only use up a job's few. */
const DEFAULT_STUCK_THRESHOLD_SECONDS = { withLauncher: 30 * 60, without: 24 * 60 * 60 };
/** A photo of a phone. Measured: the hungriest one takes the process to 940 MiB for a few seconds. */
const DEFAULT_THUMBNAIL_MEGAPIXELS = 16;
/** Measured: 1.2 GiB. The server has 2 GiB in Compose and in the cloud modules, and 30 megapixels take 1.5 of them. */
const MAX_THUMBNAIL_MEGAPIXELS = 24;

export type Env = Record<string, string | undefined>;

/** Each setting that can be wrong on its own. `loadConfig` stops at the first mistake. */
export const settingParsers = (platform: Platform): ((env: Env) => unknown)[] => [
  checkSwitches,
  refuseUnknownContainerSettings,
  checkSiteIsolation,
  (env) => containerLauncher(env, platform),
  (env) => objectStoreConfig(env, platform),
  parseLibsqlConfig,
  parseTenancyConfig,
  parseServiceClients,
  (env) => anonymousUploadEnabled(env, env.BASE_URL || "http://localhost"),
  (env) => parseCredentialedOrigins(env.CREDENTIALED_ORIGINS),
  (env) => env.DELIVERY_TOKEN_KEYS && parseDeliveryTokenKeys(env.DELIVERY_TOKEN_KEYS),
  (env) => parseSignedPathPrefix(env.COMPAT_SIGNED_PATH_PREFIX),
  proxyHops,
  (env) => portOf(env, "PORT"),
  (env) => portOf(env, "INTERNAL_PORT"),
  serveSide,
  (env) => positive(env, "ASSET_TTL_SECONDS", 1),
  (env) => positive(env, "EXTRACTION_STUCK_THRESHOLD_SECONDS", 1),
  (env) => positive(env, "INTEGRITY_BACKFILL_BATCH_SIZE", 1),
  (env) => positive(env, "STOP_TIMEOUT_SECONDS", 1),
  (env) => thumbnailMegapixels(env.THUMBNAIL_MAX_MEGAPIXELS),
  parseStorageQuotas,
  (env) => parseEventRetention(env),
  (env) => parseOriginalVersions(env.ORIGINAL_VERSIONS),
  (env) => parseUpstreams(env.COMPAT_UPSTREAMS),
  (env) => parseRequestLog(env.REQUEST_LOG),
  compatHostsOf,
  (env) => compatS3Of(env, compatHostsOf(env)),
  (env) => compatNoticeOf(env, compatHostsOf(env)),
];

export function loadConfig(env: Env, platform: Platform = PLAIN_NODE): NodeConfig {
  checkSwitches(env);
  refuseUnknownContainerSettings(env);
  const port = portOf(env, "PORT") ?? DEFAULT_PORT;
  const internalPort = portOf(env, "INTERNAL_PORT");
  if (internalPort === port) throw new Error("INTERNAL_PORT must not be PORT");
  const ownSide = serveSide(env);
  const isolation = checkSiteIsolation(env);
  const baseUrl = baseUrlOf(env);
  const compatHosts = compatHostsOf(env);
  const anonymousUpload = anonymousUploadEnabled(env, baseUrl);
  const blobStorageEnabled = env.BLOB_STORAGE_ENABLED === "true";
  const launcher = containerLauncher(env, platform);
  const containerCallbackUrl = env.CONTAINER_CALLBACK_URL
    ? callbackUrl(env.CONTAINER_CALLBACK_URL, { compatHosts, siteHostSuffix: env.SITE_HOST_SUFFIX })
    : baseUrl;
  // With site hosts, any other host is a site's, so the cron would get 404 there.
  if (ownSide === null && internalPort === null && isSiteHost(new URL(containerCallbackUrl).host, { baseUrl, suffix: env.SITE_HOST_SUFFIX })) {
    throw new Error("CONTAINER_CALLBACK_URL with another host than BASE_URL needs INTERNAL_PORT or SERVE_SIDE");
  }
  const objectStore = objectStoreConfig(env, platform);
  const loopbackOnly = anonymousUpload && env.ANONYMOUS_UPLOAD_IN_PRODUCTION !== "true";
  if (env.HTTP2 === "true" && loopbackOnly) throw new Error("HTTP2=true is for a server behind a proxy, and this one listens on loopback only");
  if (launcher !== "none") {
    if (internalPort === null && !launcher.onePort) {
      throw new Error("a container launcher needs INTERNAL_PORT: containers read untrusted files and must not reach the public port");
    }
    if (internalPort === null && ownSide === null) {
      throw new Error(`CONTAINER_LAUNCHER=${launcher.kind} needs SERVE_SIDE: one server for clients, and one for containers and the cron`);
    }
    requireLauncherSettings({ objectStore, loopbackOnly, containerCallbackUrl, internalApiSecret: env.INTERNAL_API_SECRET });
  }
  return {
    port,
    internalPort,
    side: ownSide ?? (internalPort === null ? "both" : "public"),
    baseUrl,
    // ":memory:" is the default on purpose: an unconfigured run is a scratch
    // run, and a stray SQLite file in the working directory is worse than
    // losing state on restart.
    sqlitePath: env.SQLITE_PATH || ":memory:",
    remoteDatabase: parseLibsqlConfig(env),
    internalApiSecret: env.INTERNAL_API_SECRET || undefined,
    requestLog: parseRequestLog(env.REQUEST_LOG),
    signingSecret: env.SIGNING_SECRET || undefined,
    credentialedOrigins: parseCredentialedOrigins(env.CREDENTIALED_ORIGINS),
    anonymousUploadEnabled: anonymousUpload,
    blobStorageEnabled,
    loopbackOnly,
    http2: env.HTTP2 === "true",
    trustProxy: env.TRUST_PROXY === "true",
    trustedProxyHops: proxyHops(env),
    assetTtlSeconds: positive(env, "ASSET_TTL_SECONDS", DEFAULT_ASSET_TTL_SECONDS),
    oidcIssuerUrl: env.OIDC_ISSUER_URL || undefined,
    oidcAudience: env.OIDC_AUDIENCE || undefined,
    siteHostSuffix: env.SITE_HOST_SUFFIX || undefined,
    siteDomainIsPublicSuffix: isolation.publicSuffixOverride,
    siteDnsResolverUrl: env.SITE_DNS_RESOLVER_URL || undefined,
    siteFallbackOrigin: env.SITE_FALLBACK_ORIGIN || undefined,
    tenancy: parseTenancyConfig(env),
    serviceClients: parseServiceClients(env),
    objectStore,
    containerLauncher: launcher,
    archiveSettings: parseArchiveSettings(env),
    backfill: {
      enabled: blobStorageEnabled && env.INTEGRITY_BACKFILL_ENABLED === "true",
      batchSize: positive(env, "INTEGRITY_BACKFILL_BATCH_SIZE", DEFAULT_BACKFILL_BATCH_SIZE),
    },
    eventRetention: parseEventRetention(env),
    originalVersions: parseOriginalVersions(env.ORIGINAL_VERSIONS),
    containerCallbackUrl,
    thumbnailMaxMegapixels: thumbnailMegapixels(env.THUMBNAIL_MAX_MEGAPIXELS),
    extractionStuckThresholdSeconds: positive(
      env,
      "EXTRACTION_STUCK_THRESHOLD_SECONDS",
      launcher === "none" ? DEFAULT_STUCK_THRESHOLD_SECONDS.without : DEFAULT_STUCK_THRESHOLD_SECONDS.withLauncher,
    ),
    cleanupScheduled: env.CLEANUP_SCHEDULED === "true" && Boolean(env.INTERNAL_API_SECRET),
    stopTimeoutSeconds: positive(env, "STOP_TIMEOUT_SECONDS", DEFAULT_STOP_TIMEOUT_SECONDS),
    deliveryTokenKeys: env.DELIVERY_TOKEN_KEYS ? parseDeliveryTokenKeys(env.DELIVERY_TOKEN_KEYS) : null,
    compatApiHost: compatHosts.api,
    compatObjectsHost: compatHosts.objects,
    compatS3: compatS3Of(env, compatHosts),
    compatSignedPathPrefix: parseSignedPathPrefix(env.COMPAT_SIGNED_PATH_PREFIX),
    compatUpstreams: parseUpstreams(env.COMPAT_UPSTREAMS),
    compatNotice: compatNoticeOf(env, compatHosts),
    storageQuotas: parseStorageQuotas(env),
  };
}

const baseUrlOf = (env: Env) => env.BASE_URL || `http://localhost:${portOf(env, "PORT") ?? DEFAULT_PORT}`;

function compatHostsOf(env: Env): CompatHostConfig {
  return parseCompatHosts({ api: env.COMPAT_GCS_HOST, objects: env.COMPAT_OBJECTS_HOST, s3: env.COMPAT_S3_HOST }, { baseUrl: baseUrlOf(env), siteHostSuffix: env.SITE_HOST_SUFFIX });
}

const compatS3Of = (env: Env, { s3 }: CompatHostConfig) => parseS3Settings(s3, { region: env.COMPAT_S3_REGION, secretKeys: env.COMPAT_SECRET_KEYS });

const compatNoticeOf = (env: Env, { api }: CompatHostConfig) =>
  parseNoticeConfig({ notice: env.COMPAT_ARCHIVE_NOTICE, key: env.COMPAT_NOTICE_KEY }, compatApiOrigin(api, baseUrlOf(env)));

function callbackUrl(value: string, others: { compatHosts: CompatHostConfig; siteHostSuffix: string | undefined }): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  const plain = url && url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash;
  if (!plain || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new Error("CONTAINER_CALLBACK_URL must be an http:// or https:// URL with only a host and an optional port");
  }
  const suffix = normalizeSiteHostSuffix(others.siteHostSuffix);
  if (classifyCompatHost(url.host, others.compatHosts) || (suffix && siteHostLabel(url.host, suffix) !== null)) {
    throw new Error("CONTAINER_CALLBACK_URL must not use a host of COMPAT_GCS_HOST, COMPAT_OBJECTS_HOST, COMPAT_S3_HOST or SITE_HOST_SUFFIX");
  }
  return url.origin;
}

function objectStoreConfig(env: Env, { storeCredentials }: Platform): S3ClientConfig | null {
  if (!storeCredentials) return parseS3Config(env);
  const location = parseS3Location(env);
  return location && { ...location, credentials: storeCredentials(env) };
}

function containerLauncher(env: Env, { launchers }: Platform): ContainerLauncherConfig {
  const kind = env.CONTAINER_LAUNCHER || "none";
  if (Object.hasOwn(launchers, kind)) return launchers[kind](env);
  // Deliberately not a silent fallback: a deployment that asked for another
  // launcher would look healthy while every extraction stalled.
  if (kind !== "none") throw new Error(`CONTAINER_LAUNCHER must be ${["none", ...Object.keys(launchers)].map((name) => `"${name}"`).join(" or ")}`);
  return kind;
}

/** Containers reach files and report progress through this server, so a launcher is useless without these. */
function requireLauncherSettings(settings: {
  objectStore: S3ClientConfig | null;
  loopbackOnly: boolean;
  containerCallbackUrl: string;
  internalApiSecret: string | undefined;
}): void {
  const required = "a container launcher needs";
  if (!settings.objectStore) throw new Error(`${required} OBJECT_STORE_*: containers read and write files there`);
  if ((settings.internalApiSecret ?? "").length < MIN_GRANT_SECRET_LENGTH) {
    throw new Error(`${required} INTERNAL_API_SECRET with at least ${MIN_GRANT_SECRET_LENGTH} random characters`);
  }
  if (isApexHost(new URL(settings.containerCallbackUrl).host, "", undefined)) {
    throw new Error(`${required} CONTAINER_CALLBACK_URL, an address of this server that containers can reach; localhost is the container itself`);
  }
  if (settings.loopbackOnly) {
    throw new Error(`${required} a server that listens beyond loopback: set ANONYMOUS_UPLOAD_IN_PRODUCTION="true" or turn ANONYMOUS_UPLOAD_ENABLED off`);
  }
}

function proxyHops(env: Env): number {
  const value = env.TRUSTED_PROXY_HOPS;
  if (!value) return 0;
  if (!/^\d$/.test(value)) throw new Error("TRUSTED_PROXY_HOPS must be a whole number from 0 to 9");
  if (value !== "0" && env.TRUST_PROXY === "true") throw new Error("set only one of TRUST_PROXY and TRUSTED_PROXY_HOPS");
  return Number(value);
}

function thumbnailMegapixels(value: string | undefined): number {
  if (!value) return DEFAULT_THUMBNAIL_MEGAPIXELS;
  if (!/^\d+$/.test(value) || Number(value) > MAX_THUMBNAIL_MEGAPIXELS) {
    throw new Error(`THUMBNAIL_MAX_MEGAPIXELS must be a whole number from 0 to ${MAX_THUMBNAIL_MEGAPIXELS}`);
  }
  return Number(value);
}

function positive(env: Env, name: string, fallback: number): number {
  const value = env[name];
  if (!value) return fallback;
  if (!/^[1-9]\d{0,14}$/.test(value)) throw new Error(`${name} must be a whole number above 0, without a unit`);
  return Number(value);
}

function portOf(env: Env, name: string): number | null {
  const value = env[name];
  if (!value) return null;
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65_535) throw new Error(`${name} must be a port from 1 to 65535`);
  return Number(value);
}

function serveSide(env: Env): "public" | "internal" | null {
  const value = env.SERVE_SIDE;
  if (!value) return null;
  if (value !== "public" && value !== "internal") throw new Error('SERVE_SIDE must be "public" or "internal"');
  if (env.INTERNAL_PORT) throw new Error("set only one of SERVE_SIDE and INTERNAL_PORT");
  return value;
}

/** Read by comparing with "true", so anything else would quietly mean no. */
const SWITCHES = [
  "ANONYMOUS_UPLOAD_ENABLED", "ANONYMOUS_UPLOAD_IN_PRODUCTION", "CLEANUP_SCHEDULED", "HTTP2", "INTEGRITY_BACKFILL_ENABLED", "SITE_DOMAIN_IS_PUBLIC_SUFFIX", "TRUST_PROXY",
];

function checkSwitches(env: Env): void {
  const wrong = SWITCHES.filter((name) => env[name] && env[name] !== "true" && env[name] !== "false");
  if (wrong.length > 0) throw new Error(`${wrong.join(" and ")} must be "true" or "false"`);
}
