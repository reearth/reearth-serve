/**
 * The `site_hosts` port (ADR-013 B2).
 *
 * One row per hostname. The hostname is the full host — `{name}{suffix}` for a
 * subdomain, the customer's host for a custom domain (B5) — so the resolver's
 * lookup is a primary-key read on the value it already has, and both kinds
 * live in one table behind one resolver.
 */

export type SiteHostKind = "subdomain" | "custom";

/** `certificateStatus` of a released row whose certificate is gone (B5). */
export const CERTIFICATE_RELEASED = "released";

export interface SiteHost {
  /** Full host, lowercase. Primary key. */
  hostname: string;
  /** Target asset. Null only on a released row (B3). */
  assetId: string | null;
  /** Owning project: listing, quota and authorization all key off it. */
  projectId: string;
  kind: SiteHostKind;
  /** Null for `subdomain` — nothing to verify; the TXT check for `custom` (B5). */
  verifiedAt: number | null;
  /**
   * The value the customer publishes as `TXT _reearth-serve-verify.{hostname}`
   * (B5). Set when a `custom` row is created and compared on every verify
   * attempt; null on `subdomain` rows.
   */
  verificationToken: string | null;
  /**
   * What the `CustomHostnameProvisioner` last reported for this hostname (B5).
   * Null until the row is verified; a cache of the provider's state, never the
   * source of truth. On a released row, `CERTIFICATE_RELEASED` once the
   * certificate has been given up.
   */
  certificateStatus: string | null;
  /** Non-null ⇒ held but not serving (B3 disable; unused until then). */
  disabledAt: number | null;
  /** Whether `v{n}--` / `latest--` hosts resolve (B4). Off by default. */
  previews: boolean;
  /**
   * Whether those hosts may show the original upload, version 0 (ADR-005).
   * Turning previews on sets it. Absent means no: previews that were already
   * on did not agree to it.
   */
  previewsOriginal?: boolean;
  /** A released subdomain stays with the project (B3). */
  releasedAt: number | null;
  createdAt: number;
  createdBy: string | null;
}

export type SiteHostClaim = Pick<SiteHost, "hostname" | "assetId" | "createdAt">;

/** The creation time also identifies a claim when the clock repeats or goes backwards. */
export function claimTime(now: number, seen: SiteHost | null): number {
  return seen ? Math.max(now, seen.createdAt + 1) : now;
}

/** The mutable part of a claimed row. Omitted fields are left alone. */
export interface SiteHostPatch {
  /** Timestamp to disable at, or null to enable (B3). */
  disabledAt?: number | null;
  /** Whether `v{n}--` / `latest--` hosts resolve (B4), the original's included. */
  previews?: boolean;
  /** Timestamp the TXT check passed at (B5). Never cleared once set. */
  verifiedAt?: number | null;
  /** The provisioner's latest word on the certificate (B5). */
  certificateStatus?: string | null;
}

/** Per-project cap on active names. */
export const SITE_HOST_QUOTA = 20;
export const RELEASED_SUBDOMAIN_QUOTA = 100;

export interface SiteHostCounts {
  active: number;
  released: number;
}

export type SiteHostInsertResult = "claimed" | "name_taken" | "limit_reached" | "asset_not_found" | { released: number };

export interface SiteHostStore {
  find(hostname: string): Promise<SiteHost | null>;
  /** Active (not released) rows of an asset. */
  listByAsset(assetId: string): Promise<SiteHost[]>;
  /** Active (not released) rows of a project. */
  listByProject(projectId: string): Promise<SiteHost[]>;
  /** All released subdomains and verified custom domains released after the cutoff. */
  listReleasedByProject(projectId: string, customReleasedAfter: number): Promise<SiteHost[]>;
  /** Store a claim only if the asset exists, the project has room and the name is free or still matches the read. */
  insert(host: SiteHost, seen?: SiteHost | null): Promise<SiteHostInsertResult>;
  /** Both operations return false if the active claim has changed since the read. */
  update(claim: SiteHostClaim, patch: SiteHostPatch): Promise<boolean>;
  release(claim: SiteHostClaim, releasedAt: number): Promise<boolean>;
  /**
   * Released verified custom domains whose certificate has not been given up
   * yet, oldest release first. The cleanup cron retries them, so a deprovision
   * that failed, or never ran because the process died after the release
   * committed, is not left behind.
   */
  listCertificatesToRelease(limit: number): Promise<SiteHost[]>;
  /** Record that a released row's certificate is gone; see `CERTIFICATE_RELEASED`. */
  markCertificateReleased(hostname: string, createdAt: number): Promise<boolean>;
  countByProject(projectId: string): Promise<SiteHostCounts>;
  /** Remove custom domains released before the cutoff and return their hostnames. */
  purgeCustomDomainsBefore(before: number, limit: number): Promise<string[]>;
}
