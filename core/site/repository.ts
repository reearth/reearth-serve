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
  /** Set instead of deleting; starts the 30-day cooldown (B3). */
  releasedAt: number | null;
  createdAt: number;
  createdBy: string | null;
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

export interface SiteHostStore {
  find(hostname: string): Promise<SiteHost | null>;
  /** Active (not released) rows of an asset. */
  listByAsset(assetId: string): Promise<SiteHost[]>;
  /** Active (not released) rows of a project. */
  listByProject(projectId: string): Promise<SiteHost[]>;
  /**
   * Claim a hostname. Returns false when the hostname is already present —
   * including a released row inside its cooldown — so a lost race reports
   * "name is taken" rather than overwriting someone else's row. Also false
   * when `host.assetId` no longer exists, checked in the same statement: a
   * claim that races the asset's delete must not leave an active name pointing
   * at nothing, since the delete's release has already run.
   */
  insert(host: SiteHost): Promise<boolean>;
  /**
   * Change an active row of `assetId`. False, and no change, when the asset no
   * longer holds the name: a race must neither revive a released row nor patch
   * a row that another asset has claimed since the caller read it.
   */
  update(hostname: string, assetId: string, patch: SiteHostPatch): Promise<boolean>;
  /**
   * Hard-remove a row that no longer holds its name, so that it can be claimed.
   * Does nothing when the row changed hands, was verified or was released since
   * `seen` was read.
   */
  remove(seen: SiteHost): Promise<void>;
  /**
   * Release an active row of `assetId`: set `released_at`, null `asset_id`.
   * False, and no change, when the asset no longer holds the name.
   */
  release(hostname: string, assetId: string, releasedAt: number): Promise<boolean>;
  /**
   * Released verified custom domains whose certificate has not been given up
   * yet, oldest release first. The cleanup cron retries them, so a deprovision
   * that failed, or never ran because the process died after the release
   * committed, is not left behind.
   */
  listCertificatesToRelease(limit: number): Promise<SiteHost[]>;
  /** Record that a released row's certificate is gone; see `CERTIFICATE_RELEASED`. */
  markCertificateReleased(hostname: string): Promise<void>;
  /** Active rows in a project, for the per-project quota. */
  countActiveByProject(projectId: string): Promise<number>;
  /** Purge released rows whose cooldown ended before `before`. Returns them. */
  purgeReleasedBefore(before: number, limit: number): Promise<string[]>;
}
