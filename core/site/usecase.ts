/**
 * Claiming, listing and releasing site names (ADR-013 B2, B3).
 *
 * Everything here is provider-independent and takes its collaborators as
 * arguments, so the handler layer only translates HTTP. `now` is injected
 * rather than read from the clock so the cooldown and the purge are testable
 * without waiting 30 days.
 */

import { notFoundRefusal, type Refusal } from "../errors";
import type { KeyValue } from "../kv/port";
import type { AssetMetadata } from "../asset/model";
import { hostCacheKey } from "./resolver";
import { cooldownError, NAME_ERRORS, toSiteName, validateSiteName } from "./names";
import {
  CUSTOM_HOST_ERRORS, validateCustomHostname,
  verificationRecordName, verificationRecordValue, verificationToken,
} from "./custom";
import type { DnsResolver } from "./dns";
import type { CustomHostnameProvisioner } from "./provisioner";
import { apexHost } from "./middleware";
import { claimTime, RELEASED_SUBDOMAIN_QUOTA, SITE_HOST_QUOTA, type SiteHost, type SiteHostKind, type SiteHostPatch, type SiteHostStore } from "./repository";

/** Waiting period for a released, verified custom domain (B5). */
export const CUSTOM_DOMAIN_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

/** How many TXT lookups a project gets per hostname and window (B5). */
export const VERIFY_ATTEMPT_LIMIT = 10;
export const VERIFY_ATTEMPT_WINDOW_SECONDS = 60 * 60;

export const SITE_HOST_ERRORS = {
  notEnabled: "site hosts are not enabled on this server",
  projectRequired: "names require a project asset",
  archiveRequired: "names require an archive asset",
  quota: `project has reached its limit of ${SITE_HOST_QUOTA} site names`,
  released: "name has been released",
  releasedLimit: (count: number) =>
    `project holds ${count} released site names. A new name needs fewer than ${RELEASED_SUBDOMAIN_QUOTA} released and fewer than ${SITE_HOST_QUOTA} active. ` +
    "Each reclaim moves one to active. Releasing moves one back. At 119 subdomains, an operator must free at least one.",
} as const;

type SiteHostResult = { ok: true; host: SiteHost } | Refusal;

export interface SiteHostDeps {
  hosts: SiteHostStore;
  /** Resolution cache; entries are dropped on every change to a row (B6). */
  cache?: KeyValue;
  /** `SITE_HOST_SUFFIX`. Undefined ⇒ claiming is unavailable (reads are not). */
  suffix: string | undefined;
  /** `BASE_URL`; its host is the apex a custom domain may not be (B5). */
  baseUrl?: string;
  /** TXT lookups for custom-domain verification (B5). */
  dns?: DnsResolver;
  /** Certificates for custom domains (B5). */
  provisioner?: CustomHostnameProvisioner;
  /**
   * Where a customer points their CNAME: `SITE_FALLBACK_ORIGIN` if the
   * platform has one (Cloudflare for SaaS does), otherwise the apex.
   */
  fallbackOrigin?: string;
}

/** The CNAME target a custom domain is told to point at (B5). */
export function cnameTarget(deps: SiteHostDeps): string {
  return deps.fallbackOrigin || apexHost(deps.baseUrl ?? "") || "";
}

export interface ClaimParams {
  asset: AssetMetadata;
  /** Bare label or full host; both round-trip. */
  hostname: string;
  kind?: SiteHostKind;
  userId: string | null;
  now?: number;
}

export async function claimSiteHost(deps: SiteHostDeps, params: ClaimParams): Promise<SiteHostResult> {
  const now = params.now ?? Date.now();
  const kind = params.kind ?? "subdomain";

  // Without a suffix there is no host to claim: the row would name a host that
  // resolves nowhere. Reading and listing stay available either way, so an
  // operator can enable the feature later without losing rows.
  if (!deps.suffix) {
    return { ok: false, code: "site_hosts_unavailable", detail: SITE_HOST_ERRORS.notEnabled };
  }
  if (!params.asset.projectId) {
    return { ok: false, code: "asset_without_project", detail: SITE_HOST_ERRORS.projectRequired };
  }
  // A name promises a site, and a site is an extracted archive. Pointing a
  // hostname at a single GeoJSON would promise one that does not exist (B1).
  if (params.asset.type !== "archive") {
    return { ok: false, code: "asset_not_archive", detail: SITE_HOST_ERRORS.archiveRequired };
  }

  // The two kinds are validated by different rule sets: a label under our own
  // suffix is ours to reserve words in (B2), a domain the customer owns is not
  // (B5). Both produce the full host the row is keyed by.
  let hostname: string;
  if (kind === "custom") {
    const custom = validateCustomHostname(params.hostname, {
      suffix: deps.suffix,
      apexHost: apexHost(deps.baseUrl ?? "") ?? undefined,
    });
    if (!custom.ok) return custom;
    hostname = custom.hostname;
  } else {
    const check = validateSiteName(toSiteName(params.hostname, deps.suffix));
    if (!check.ok) return check;
    hostname = `${check.name}${deps.suffix}`;
  }

  const counts = await deps.hosts.countByProject(params.asset.projectId);
  if (counts.active >= SITE_HOST_QUOTA) {
    return { ok: false, code: "limit_reached", detail: SITE_HOST_ERRORS.quota };
  }

  const token = kind === "custom" ? await verificationToken(params.asset.projectId, hostname) : null;

  const existing = await deps.hosts.find(hostname);
  if (existing) {
    const held = await holdError(deps, existing, params.asset.projectId, kind, token, now);
    if (held) return held;
  }

  if (kind === "subdomain" && existing?.kind !== "subdomain" && counts.released >= RELEASED_SUBDOMAIN_QUOTA) {
    return { ok: false, code: "limit_reached", detail: SITE_HOST_ERRORS.releasedLimit(counts.released) };
  }

  const host: SiteHost = {
    hostname,
    assetId: params.asset.id,
    projectId: params.asset.projectId,
    kind,
    // A `subdomain` is verified by construction — it is under a suffix we
    // control. A `custom` row starts unverified and does not resolve until its
    // TXT record is found (B5).
    verifiedAt: null,
    verificationToken: token,
    certificateStatus: null,
    disabledAt: null,
    previews: false,
    releasedAt: null,
    createdAt: claimTime(now, existing),
    createdBy: params.userId,
  };
  const result = await deps.hosts.insert(host, existing);
  if (typeof result === "object") {
    return { ok: false, code: "limit_reached", detail: SITE_HOST_ERRORS.releasedLimit(result.released) };
  }
  if (result === "asset_not_found") return notFoundRefusal(result);
  if (result === "name_taken") return { ok: false, code: result, detail: NAME_ERRORS.taken };
  if (result === "limit_reached") return { ok: false, code: result, detail: SITE_HOST_ERRORS.quota };

  // The resolver may have cached this hostname as a miss (a visitor who tried
  // the name before it existed); drop it so the site is live immediately.
  await dropCache(deps.cache, [hostname]);

  return { ok: true, host };
}

/**
 * Why `existing` still holds its name against a claim by `projectId`, or null
 * when it does not (ADR-013 B5).
 *
 * A custom domain that was never verified has served nothing and proved
 * nothing, so it yields to a project whose TXT record is published, and once
 * released it has no cooldown.
 */
async function holdError(
  deps: SiteHostDeps, existing: SiteHost, projectId: string, kind: SiteHostKind, token: string | null, now: number,
): Promise<Refusal | null> {
  const unproven = existing.kind === "custom" && existing.verifiedAt === null;
  if (existing.releasedAt !== null) {
    if (existing.kind === "subdomain") {
      return kind === "subdomain" && existing.projectId === projectId
        ? null : { ok: false, code: "name_taken", detail: NAME_ERRORS.taken };
    }
    const until = existing.releasedAt + CUSTOM_DOMAIN_COOLDOWN_MS;
    return unproven || now >= until ? null : { ok: false, code: "name_released", detail: cooldownError(until) };
  }
  if (!unproven || token === null || existing.projectId === projectId) {
    return { ok: false, code: "name_taken", detail: NAME_ERRORS.taken };
  }
  if (!await takeVerifyAttempt(deps.cache, projectId, existing.hostname, VERIFY_ATTEMPT_LIMIT)) {
    return { ok: false, code: "rate_limited", detail: CUSTOM_HOST_ERRORS.rateLimited };
  }
  return await recordPublished(deps, existing.hostname, token)
    ? null
    : { ok: false, code: "name_taken", detail: CUSTOM_HOST_ERRORS.contested(existing.hostname, token) };
}

export interface UpdateParams {
  /** The asset the caller is acting through; the row must belong to it. */
  assetId: string;
  /** The asset's project, for deciding what a released row is allowed to say. */
  projectId: string | undefined;
  hostname: string;
  /** B3: true sets `disabled_at`, false clears it. Undefined leaves it alone. */
  disabled?: boolean;
  /** B4: `v{n}--` / `latest--` previews. Undefined leaves it alone. */
  previews?: boolean;
  now?: number;
}

/**
 * Change a claimed name's publish state (B3) or its preview flag (B4).
 *
 * Disabling holds the name and takes the site down (`503`); enabling puts it
 * back. A released name has no asset to update.
 */
export async function updateSiteHost(deps: SiteHostDeps, params: UpdateParams): Promise<SiteHostResult> {
  const now = params.now ?? Date.now();
  const hostname = toFullHost(params.hostname, deps.suffix);

  const existing = await deps.hosts.find(hostname);
  if (!existing) return notFoundRefusal("host_not_found");
  if (existing.releasedAt !== null) {
    // The row's asset is gone, so ownership is judged by the project that still
    // holds the name. Someone else's released name is a 404: this endpoint must
    // not confirm that a name exists to a caller who cannot act on it.
    return existing.projectId === params.projectId && params.projectId !== undefined
      ? { ok: false, code: "name_released", detail: SITE_HOST_ERRORS.released }
      : notFoundRefusal("host_not_found");
  }
  if (existing.assetId !== params.assetId) return notFoundRefusal("host_not_found");
  // B5: `v{n}--name` has no meaning on a domain the customer owns — the label
  // is theirs, not ours to prefix. Silently ignoring the flag would leave the
  // API claiming previews are on for hosts that will never answer.
  if (params.previews === true && existing.kind === "custom") {
    return { ok: false, code: "previews_unavailable", detail: CUSTOM_HOST_ERRORS.previews };
  }

  const patch: SiteHostPatch = {
    ...(params.disabled !== undefined && { disabledAt: params.disabled ? now : null }),
    ...(params.previews !== undefined && { previews: params.previews }),
  };
  if (!await deps.hosts.update(existing, patch)) return notFoundRefusal("host_not_found");

  // The resolver caches the row's state, disabled included, so the switch has
  // to reach the cache or the site would take up to a minute to go down.
  await dropCache(deps.cache, [hostname]);

  return {
    ok: true,
    host: {
      ...existing,
      disabledAt: patch.disabledAt !== undefined ? patch.disabledAt : existing.disabledAt,
      previews: patch.previews ?? existing.previews,
      previewsOriginal: patch.previews ?? existing.previewsOriginal,
    },
  };
}

export type ReleaseResult = { ok: true } | Refusal;

/**
 * Release detaches the host from its asset. The project keeps its subdomains.
 */
export async function releaseSiteHost(
  deps: SiteHostDeps,
  params: { assetId: string; hostname: string; now?: number },
): Promise<ReleaseResult> {
  const now = params.now ?? Date.now();
  const hostname = toFullHost(params.hostname, deps.suffix);

  const existing = await deps.hosts.find(hostname);
  // A released row is already gone as far as this asset is concerned, and a
  // row belonging to another asset must not be confirmed to exist.
  if (!existing || existing.releasedAt !== null || existing.assetId !== params.assetId) {
    return notFoundRefusal("host_not_found");
  }

  if (!await deps.hosts.release(existing, now)) {
    return notFoundRefusal("host_not_found");
  }
  await dropCache(deps.cache, [hostname]);
  // B5: give the certificate up too. The name is released either way; a
  // deprovision that fails here is retried by the cleanup cron.
  if (existing.kind === "custom" && existing.verifiedAt !== null) {
    await deprovision(deps, existing);
  }

  return { ok: true };
}

/**
 * Give a released row's certificate up and record that it is gone. A failure
 * is logged, not thrown: the row stays in `listCertificatesToRelease` and the
 * cleanup cron tries again.
 */
async function deprovision(deps: SiteHostDeps, { hostname, createdAt }: SiteHost): Promise<boolean> {
  if (!deps.provisioner) return false;
  try {
    await deps.provisioner.deprovision(hostname);
    return await deps.hosts.markCertificateReleased(hostname, createdAt);
  } catch (e) {
    console.warn(
      `Deprovisioning the certificate for ${hostname} failed; the cleanup cron will retry:`,
      e instanceof Error ? e.message : e,
    );
    return false;
  }
}

// --- Custom domains: verification (ADR-013 B5) ---

export interface VerifyParams {
  assetId: string;
  hostname: string;
  now?: number;
}

/**
 * Check the customer's `TXT _reearth-serve-verify.{hostname}` record and, if
 * it carries this row's token, verify the row and start certificate issuance.
 *
 * Verification is idempotent: an already-verified row is a `200` that refreshes
 * the certificate status rather than an error, because the customer's natural
 * reaction to "is it live yet?" is to run verify again.
 */
export async function verifySiteHost(deps: SiteHostDeps, params: VerifyParams): Promise<SiteHostResult> {
  const now = params.now ?? Date.now();
  const hostname = toFullHost(params.hostname, deps.suffix);

  const existing = await deps.hosts.find(hostname);
  if (!existing || existing.releasedAt !== null || existing.assetId !== params.assetId) {
    return notFoundRefusal("host_not_found");
  }
  // Nothing to verify about a name under our own suffix, and answering 200
  // would suggest there had been.
  if (existing.kind !== "custom") {
    return { ok: false, code: "not_custom_domain", detail: CUSTOM_HOST_ERRORS.notCustom };
  }

  // A DNS lookup per request is a free amplifier otherwise: the endpoint is
  // authenticated, but one member can still point it at a resolver in a loop.
  if (!await takeVerifyAttempt(deps.cache, existing.projectId, hostname, VERIFY_ATTEMPT_LIMIT)) {
    return { ok: false, code: "rate_limited", detail: CUSTOM_HOST_ERRORS.rateLimited };
  }

  const verifiedAt = existing.verifiedAt ?? now;
  if (existing.verifiedAt === null) {
    if (!await recordPublished(deps, hostname, existing.verificationToken ?? "")) {
      return { ok: false, code: "domain_not_verified", detail: CUSTOM_HOST_ERRORS.unverified };
    }
    // Verified first, so that a certificate is only ever requested for a row
    // that keeps the name.
    const pending = deps.provisioner ? "pending" : null;
    if (!await deps.hosts.update(existing, { verifiedAt, certificateStatus: pending })) {
      return notFoundRefusal("host_not_found");
    }
    // The resolver caches the unverified row as a miss, so the host would stay
    // 404 for up to a minute without this.
    await dropCache(deps.cache, [hostname]);
  } else if (existing.certificateStatus === "active" || !deps.provisioner) {
    return { ok: true, host: existing };
  }

  // Asked for on every verify until it is active, because an earlier request
  // may have failed or never been sent. The provider answers a repeated one
  // with the state it has.
  const certificateStatus = await provisionCertificate(deps, hostname);
  if (!await deps.hosts.update(existing, { certificateStatus })) {
    const current = await deps.hosts.find(hostname);
    if (current?.createdAt === existing.createdAt && current.releasedAt !== null) await deprovision(deps, current);
    return notFoundRefusal("host_not_found");
  }

  return { ok: true, host: { ...existing, verifiedAt, certificateStatus } };
}

/**
 * Whether the domain's DNS carries this token. Resolvers hand back every TXT
 * record at the name, and a domain usually has several (SPF, other vendors'
 * proofs); one match is the proof.
 */
async function recordPublished(deps: SiteHostDeps, hostname: string, token: string): Promise<boolean> {
  const expected = verificationRecordValue(token);
  const records = await deps.dns?.lookupTxt(verificationRecordName(hostname)) ?? [];
  return records.some((record) => record.trim() === expected);
}

/**
 * Ask the provisioner where issuance got to and write the answer back, for a
 * row whose certificate is not active yet. Cheap (one provider call) and it is
 * what turns "pending" into "active" without the operator doing anything.
 */
export async function refreshCertificateStatus(
  deps: SiteHostDeps,
  host: SiteHost,
): Promise<SiteHost | null> {
  if (!deps.provisioner || host.kind !== "custom" || host.verifiedAt === null || host.assetId === null) return host;
  if (host.certificateStatus === "active") return host;

  let status: string;
  try {
    status = (await deps.provisioner.status(host.hostname)).status;
  } catch (e) {
    // The row is the customer's, not the provider's; a provider outage must
    // not turn a GET into a 500.
    console.warn(
      `Reading the certificate status of ${host.hostname} failed:`,
      e instanceof Error ? e.message : e,
    );
    return host;
  }
  if (status === host.certificateStatus) return host;

  if (!await deps.hosts.update(host, { certificateStatus: status })) return null;
  return { ...host, certificateStatus: status };
}

async function provisionCertificate(deps: SiteHostDeps, hostname: string): Promise<string | null> {
  if (!deps.provisioner) return null;
  try {
    return (await deps.provisioner.provision(hostname)).status;
  } catch (e) {
    // The TXT check is what verification means; a certificate that failed to
    // start is "pending" and the single-row GET will retry the status.
    console.warn(
      `Provisioning a certificate for ${hostname} failed:`,
      e instanceof Error ? e.message : e,
    );
    return "pending";
  }
}

/**
 * A counter over the `KeyValue` port: `limit` attempts per project and
 * hostname, so one project cannot use up another's. It starts again an hour
 * after the last counted attempt.
 * Deliberately minimal: it is a brake on a loop, not a defence against a
 * distributed attacker, and the port has no atomic increment to build anything
 * stronger on (ADR-012 §2).
 */
async function takeVerifyAttempt(
  cache: KeyValue | undefined,
  projectId: string,
  hostname: string,
  limit: number,
): Promise<boolean> {
  if (!cache) return true;
  const key = `verify-attempts:${projectId}:${hostname}`;
  try {
    const used = parseInt(await cache.get(key) ?? "", 10);
    const count = Number.isFinite(used) ? used : 0;
    if (count >= limit) return false;
    await cache.put(key, String(count + 1), { ttlSeconds: VERIFY_ATTEMPT_WINDOW_SECONDS });
    return true;
  } catch {
    // A cache that is down must not lock verification out entirely.
    return true;
  }
}

/**
 * The side effects of an asset delete that released `released` (B3: "asset
 * deletion releases, it does not cascade"). The rows themselves are released
 * inside `AtomicWrites.deleteAsset`, so this runs only after that write has
 * committed: drop each name's cache entry, and give up the certificate of a
 * verified custom domain the way `releaseSiteHost` does.
 */
export async function settleReleasedSiteHosts(deps: SiteHostDeps, released: SiteHost[]): Promise<void> {
  await dropCache(deps.cache, released.map((host) => host.hostname));
  for (const host of released) {
    if (host.kind === "custom" && host.verifiedAt !== null) await deprovision(deps, host);
  }
}

/**
 * The cleanup cron's half of certificate release (B5): retry every released
 * verified custom domain whose certificate is still outstanding, because its
 * deprovision failed or the process died between the release and the call.
 * Returns the hostnames whose certificate is now gone.
 */
export async function releaseOutstandingCertificates(
  deps: SiteHostDeps,
  options: { limit?: number } = {},
): Promise<string[]> {
  if (!deps.provisioner) return [];
  const outstanding = await deps.hosts.listCertificatesToRelease(options.limit ?? 10);
  const done: string[] = [];
  for (const host of outstanding) {
    if (await deprovision(deps, host)) done.push(host.hostname);
  }
  return done;
}

/**
 * One row of an asset (ADR-013 B5's single-row GET).
 *
 * Released rows are a `404` here as they are everywhere else on the asset's
 * routes: the row's asset is null, so it is not this asset's any more.
 */
export async function getAssetSiteHost(
  deps: SiteHostDeps,
  params: { assetId: string; hostname: string },
): Promise<SiteHost | null> {
  const hostname = toFullHost(params.hostname, deps.suffix);
  const host = await deps.hosts.find(hostname);
  if (!host || host.releasedAt !== null || host.assetId !== params.assetId) return null;
  return host;
}

export function listAssetSiteHosts(deps: SiteHostDeps, assetId: string): Promise<SiteHost[]> {
  return deps.hosts.listByAsset(assetId);
}

export function listProjectSiteHosts(deps: SiteHostDeps, projectId: string, released = false): Promise<SiteHost[]> {
  return released
    ? deps.hosts.listReleasedByProject(projectId, Date.now() - CUSTOM_DOMAIN_COOLDOWN_MS)
    : deps.hosts.listByProject(projectId);
}

export async function purgeReleasedCustomDomains(
  deps: SiteHostDeps,
  options: { now?: number; limit?: number } = {},
): Promise<string[]> {
  const now = options.now ?? Date.now();
  const purged = await deps.hosts.purgeCustomDomainsBefore(now - CUSTOM_DOMAIN_COOLDOWN_MS, options.limit ?? 100);
  await dropCache(deps.cache, purged);
  return purged;
}

/** The full host for a name given as either form. */
export function toFullHost(hostname: string, suffix: string | undefined): string {
  const name = toSiteName(hostname, suffix);
  return suffix && !name.includes(".") ? `${name}${suffix}` : name;
}

/** The URL a named site is served from; the scheme follows `baseUrl` (B1). */
export function siteHostUrl(hostname: string, baseUrl: string): string {
  let protocol = "https:";
  try {
    protocol = new URL(baseUrl).protocol;
  } catch {
    // A malformed BASE_URL is a deployment problem, not a reason to fail the
    // claim; https is the only sane default for a public hostname.
  }
  return `${protocol}//${hostname}/`;
}

async function dropCache(cache: KeyValue | undefined, hostnames: string[]): Promise<void> {
  if (!cache) return;
  for (const hostname of hostnames) {
    try {
      await cache.delete(hostCacheKey(hostname));
    } catch {
      // A stale cache entry expires within a minute on its own; failing the
      // claim over it would be worse.
    }
  }
}
