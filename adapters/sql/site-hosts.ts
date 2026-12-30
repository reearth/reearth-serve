/**
 * `SiteHostStore` over the `SqlClient` port (ADR-013 B2, ADR-012 §3).
 *
 * Its own file rather than another class in `stores.ts`: that file is already
 * the four asset/job/project stores and is close to the size where this repo
 * splits. Nothing here is Cloudflare-specific — the dialect is SQLite and the
 * transport is D1 or `node:sqlite` depending on who constructs it.
 */
import { CERTIFICATE_RELEASED, claimTime, RELEASED_SUBDOMAIN_QUOTA, SITE_HOST_QUOTA, type SiteHost, type SiteHostClaim, type SiteHostInsertResult, type SiteHostPatch, type SiteHostStore } from "../../core/site/repository";
import type { SqlClient, SqlValue } from "../../core/sql/port";
import type { Row } from "../../core/sql/port";
import { queryAll, queryFirst } from "./helpers";
import { EventRecorder } from "./events";
import { ACTIVE_SITE_HOST, siteHostChanged, siteHostClaimed, siteHostPreviewsChanged, siteHostTaken } from "./event-drafts";

export const SITE_HOST_COLUMNS =
  "hostname, asset_id, project_id, kind, verified_at, disabled_at, previews, released_at, " +
  "created_at, created_by, verification_token, certificate_status, previews_original";

const HOST_COUNTS = `COUNT(*) FILTER (WHERE released_at IS NULL) AS active,
  COUNT(*) FILTER (WHERE kind = 'subdomain' AND released_at IS NOT NULL) AS released`;

export class SqlSiteHostStore implements SiteHostStore {
  constructor(private db: SqlClient, private events = EventRecorder.off(db)) {}

  async find(hostname: string): Promise<SiteHost | null> {
    const row = await queryFirst(this.db, `SELECT ${SITE_HOST_COLUMNS} FROM site_hosts WHERE hostname = ?1`, [hostname]);
    return row ? parseSiteHost(row) : null;
  }

  async listByAsset(assetId: string): Promise<SiteHost[]> {
    const rows = await queryAll(
      this.db,
      `SELECT ${SITE_HOST_COLUMNS} FROM site_hosts WHERE asset_id = ?1 AND released_at IS NULL ORDER BY created_at ASC`,
      [assetId],
    );
    return rows.map(parseSiteHost);
  }

  async listByProject(projectId: string): Promise<SiteHost[]> {
    const rows = await queryAll(
      this.db,
      `SELECT ${SITE_HOST_COLUMNS} FROM site_hosts WHERE project_id = ?1 AND released_at IS NULL ORDER BY created_at ASC`,
      [projectId],
    );
    return rows.map(parseSiteHost);
  }

  async listReleasedByProject(projectId: string, customReleasedAfter: number): Promise<SiteHost[]> {
    const rows = await queryAll(this.db,
      `SELECT ${SITE_HOST_COLUMNS} FROM site_hosts
         WHERE project_id = ?1 AND released_at IS NOT NULL
           AND (kind = 'subdomain' OR (kind = 'custom' AND verified_at IS NOT NULL AND released_at > ?2))
         ORDER BY released_at DESC, hostname`,
      [projectId, customReleasedAfter]);
    return rows.map(parseSiteHost);
  }

  async insert(host: SiteHost, seen: SiteHost | null = null): Promise<SiteHostInsertResult> {
    const capacity = host.kind === "subdomain"
      ? `q.active < ${SITE_HOST_QUOTA} AND (q.released < ${RELEASED_SUBDOMAIN_QUOTA} OR h.kind = 'subdomain')`
      : `q.active < ${SITE_HOST_QUOTA}`;
    const available = seen
      ? `(h.hostname IS NULL OR (h.asset_id IS ?4 AND h.project_id = ?5 AND h.created_at = ?6
                                 AND h.verified_at IS ?7 AND h.released_at IS ?8 AND h.kind = ?9
                                 AND (h.kind = 'custom' OR (h.kind = 'subdomain' AND h.released_at IS NOT NULL
                                      AND h.project_id = ?2 AND ?10 = 'subdomain'))))`
      : "h.hostname IS NULL";
    const source = {
      from: `FROM assets a LEFT JOIN site_hosts h ON h.hostname = ?3
             CROSS JOIN (SELECT ${HOST_COUNTS} FROM site_hosts WHERE project_id = ?2) q
             WHERE a.id = ?1 AND ${capacity} AND ${available}`,
      args: [host.assetId, host.projectId, host.hostname,
        ...(seen ? [seen.assetId, seen.projectId, seen.createdAt, seen.verifiedAt, seen.releasedAt, seen.kind, host.kind] : [])],
    };
    const args: SqlValue[] = [...source.args];
    const values = [
      host.kind, host.verifiedAt, host.disabledAt, host.previews ? 1 : 0, host.releasedAt, claimTime(host.createdAt, seen),
      host.createdBy, host.verificationToken, host.certificateStatus, host.previewsOriginal ? 1 : 0,
    ].map((value) => `?${args.push(value)}`);
    const [write, state] = await this.events.batch([
      ...(seen?.releasedAt === null ? [siteHostTaken(source)] : []),
      siteHostClaimed(source, host.kind),
      {
        sql: `INSERT INTO site_hosts (${SITE_HOST_COLUMNS})
              SELECT ?3, ?1, ?2, ${values.join(", ")} ${source.from}
              ON CONFLICT(hostname) DO UPDATE SET
                asset_id = excluded.asset_id, project_id = excluded.project_id, kind = excluded.kind,
                verified_at = excluded.verified_at, disabled_at = excluded.disabled_at, previews = excluded.previews,
                released_at = excluded.released_at, created_at = excluded.created_at, created_by = excluded.created_by,
                verification_token = excluded.verification_token, certificate_status = excluded.certificate_status,
                previews_original = excluded.previews_original`,
        args,
      },
      {
        sql: `SELECT EXISTS (SELECT 1 FROM site_hosts h WHERE h.hostname = ?3 AND NOT ${available}) AS held,
                     EXISTS (SELECT 1 FROM assets WHERE id = ?1) AS present, ${HOST_COUNTS}
              FROM site_hosts WHERE project_id = ?2`,
        args: source.args,
      },
    ]);
    if (write.rowsAffected) return "claimed";
    if (state.rows[0].held) return "name_taken";
    if (!state.rows[0].present) return "asset_not_found";
    if (Number(state.rows[0].active) >= SITE_HOST_QUOTA) return "limit_reached";
    return { released: Number(state.rows[0].released) };
  }

  async update(claim: SiteHostClaim, patch: SiteHostPatch): Promise<boolean> {
    const sets: string[] = [];
    const binds: SqlValue[] = [claim.hostname, claim.assetId, claim.createdAt];

    if (patch.disabledAt !== undefined) {
      binds.push(patch.disabledAt);
      sets.push(`disabled_at = ?${binds.length}`);
    }
    if (patch.previews !== undefined) {
      binds.push(patch.previews ? 1 : 0);
      sets.push(`previews = ?${binds.length}`, `previews_original = ?${binds.length}`);
    }
    if (patch.verifiedAt !== undefined) {
      binds.push(patch.verifiedAt);
      sets.push(`verified_at = ?${binds.length}`);
    }
    if (patch.certificateStatus !== undefined) {
      binds.push(patch.certificateStatus);
      sets.push(`certificate_status = ?${binds.length}`);
    }
    if (sets.length === 0) return true;

    const [result] = await this.events.batch([
      ...(patch.disabledAt !== undefined
        ? [siteHostChanged(patch.disabledAt === null ? "site_host.enabled" : "site_host.disabled", claim)] : []),
      ...(patch.previews !== undefined ? [siteHostPreviewsChanged(claim, patch.previews)] : []),
      ...(patch.verifiedAt ? [siteHostChanged("site_host.verified", claim)] : []),
      { sql: `UPDATE site_hosts AS h SET ${sets.join(", ")} WHERE ${ACTIVE_SITE_HOST}`, args: binds },
    ]);
    return result.rowsAffected > 0;
  }

  async release(claim: SiteHostClaim, releasedAt: number): Promise<boolean> {
    const [result] = await this.events.batch([siteHostChanged("site_host.released", claim), {
      sql: `UPDATE site_hosts AS h SET released_at = ?4, asset_id = NULL WHERE ${ACTIVE_SITE_HOST}`,
      args: [claim.hostname, claim.assetId, claim.createdAt, releasedAt],
    }]);
    return result.rowsAffected > 0;
  }

  async listCertificatesToRelease(limit: number): Promise<SiteHost[]> {
    const rows = await queryAll(
      this.db,
      `SELECT ${SITE_HOST_COLUMNS} FROM site_hosts
         WHERE released_at IS NOT NULL AND kind = 'custom' AND verified_at IS NOT NULL
           AND (certificate_status IS NULL OR certificate_status <> ?1)
         ORDER BY released_at ASC LIMIT ?2`,
      [CERTIFICATE_RELEASED, limit],
    );
    return rows.map(parseSiteHost);
  }

  async markCertificateReleased(hostname: string, createdAt: number): Promise<boolean> {
    const result = await this.db.execute(
      `UPDATE site_hosts SET certificate_status = ?3
         WHERE hostname = ?1 AND created_at = ?2 AND kind = 'custom' AND released_at IS NOT NULL`,
      [hostname, createdAt, CERTIFICATE_RELEASED],
    );
    return result.rowsAffected > 0;
  }

  async countByProject(projectId: string) {
    const row = await queryFirst(this.db, `SELECT ${HOST_COUNTS} FROM site_hosts WHERE project_id = ?1`, [projectId]);
    return { active: Number(row!.active), released: Number(row!.released) };
  }

  async purgeCustomDomainsBefore(before: number, limit: number): Promise<string[]> {
    const rows = await queryAll(
      this.db,
      `DELETE FROM site_hosts
         WHERE hostname IN (
           SELECT hostname FROM site_hosts
             WHERE kind = 'custom' AND released_at IS NOT NULL AND released_at < ?1
             ORDER BY released_at ASC LIMIT ?2
         )
         RETURNING hostname`,
      [before, limit],
    );
    return rows.map((row) => row.hostname as string);
  }
}

/**
 * Release every active name of an asset (B3: asset deletion releases, it does
 * not cascade). Binds `?1` asset id, `?2` release time. Not a store method:
 * it runs inside `SqlAtomicWrites.deleteAsset`'s batch, so the names go only
 * if the asset row goes too. One statement, so a concurrent claim cannot slip
 * between a read and the write; RETURNING hands back the rows for cache drops
 * and certificate deprovisioning.
 */
export const SITE_HOSTS_RELEASE_BY_ASSET_SQL =
  `UPDATE site_hosts SET released_at = ?2, asset_id = NULL
     WHERE asset_id = ?1 AND released_at IS NULL
     RETURNING ${SITE_HOST_COLUMNS}`;

export function parseSiteHost(row: Row): SiteHost {
  return {
    hostname: row.hostname as string,
    assetId: (row.asset_id as string | null) ?? null,
    projectId: row.project_id as string,
    kind: row.kind as SiteHost["kind"],
    verifiedAt: (row.verified_at as number | null) ?? null,
    disabledAt: (row.disabled_at as number | null) ?? null,
    // SQLite has no boolean type; the column is 0/1.
    previews: Number(row.previews ?? 0) !== 0,
    previewsOriginal: Number(row.previews_original ?? 0) !== 0,
    releasedAt: (row.released_at as number | null) ?? null,
    createdAt: row.created_at as number,
    createdBy: (row.created_by as string | null) ?? null,
    verificationToken: (row.verification_token as string | null) ?? null,
    certificateStatus: (row.certificate_status as string | null) ?? null,
  };
}
