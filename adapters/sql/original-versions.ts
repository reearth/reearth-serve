/**
 * Version 0, the original upload, over the `SqlClient` port (ADR-005,
 * migration 0017). It is an ID on the asset's row, so every query over
 * versions reads `VERSION_ROWS`, where it stands as a row numbered 0.
 */
import type { AssetVersion } from "../../core/asset/model";
import type { OriginalVersionStore } from "../../core/asset/original-versions";
import { LastVersionError, OriginalInUseError } from "../../core/asset/repository";
import { generateId } from "../../core/asset/usecase/shared";
import type { SqlClient, SqlStatement } from "../../core/sql/port";
import { classicRetirement } from "../../core/blob/model";
import { classicRetireForOriginalStatement } from "./blob-refs";
import { CLEANUP_REQUEUE, type PendingPrefix } from "./cleanup";
import { EVENT_CONTENT_TYPES } from "./event-content-types";
import { EventRecorder, type EventDraft } from "./events";
import { queryAll, queryFirst } from "./helpers";

const SHARED_COLUMNS = "filename, content_type, size, created_at, type, status, meta, sha256, integrity, blob_key";

// The CAST gives both sides one affinity. Without it SQLite does not push a
// query's conditions, order and limit into them, and finding the latest version
// reads every version of the asset.
export const VERSION_ROWS =
  `(SELECT id, asset_id, version, user_meta, ${SHARED_COLUMNS} FROM asset_versions
    UNION ALL
    SELECT original_version_id, id, CAST(0 AS INTEGER), original_user_meta, ${SHARED_COLUMNS} FROM assets
     WHERE original_version_id IS NOT NULL AND original_deleted_at IS NULL)`;

/** In the batch that inserts the asset, after its row. Does nothing when that insert did. */
export function assignOriginalStatement(assetId: string, versionId: string): SqlStatement {
  return {
    sql: `UPDATE assets SET original_version_id = ?2, original_user_meta = user_meta
           WHERE id = ?1 AND original_version_id IS NULL`,
    args: [assetId, versionId],
  };
}

// ---------------------------------------------------------------------------
// Events (ADR-007)
// ---------------------------------------------------------------------------

const asset = { projectId: "a.project_id", assetId: "a.id" };
const ORIGINAL_REF = "'assetId', a.id, 'versionId', a.original_version_id, 'version', 0";
const FROM_ORIGINALS =
  "FROM assets a WHERE a.original_version_id IN (SELECT value FROM json_each(?1)) AND a.original_deleted_at IS NULL";
// The type without its parameters, as `eventContentType` reads it.
const CONTENT_TYPE = "lower(trim(substr(a.content_type, 1, instr(a.content_type || ';', ';') - 1)))";

/** After the statement that gave the assets these IDs, which nothing had before it. */
export function originalsCreated(versionIds: string[]): EventDraft {
  return {
    ...asset, type: "asset.version.created",
    data: `json_object(${ORIGINAL_REF}, 'size', a.size,
             'contentType', (SELECT value FROM json_each(?2) WHERE value = ${CONTENT_TYPE}), 'status', a.status)`,
    from: FROM_ORIGINALS, args: [JSON.stringify(versionIds), JSON.stringify([...EVENT_CONTENT_TYPES])],
  };
}

/** Before the statement that ends them: the deletions, and the active versions that go with them. */
function originalsRemoved(versionIds: string[]): EventDraft[] {
  const args = [JSON.stringify(versionIds)];
  return [
    { ...asset, type: "asset.version.deleted", data: `json_object(${ORIGINAL_REF})`, from: FROM_ORIGINALS, args },
    {
      ...asset, type: "asset.active_version.changed",
      data: "json_object('assetId', a.id, 'from', a.active_version_id, 'to', NULL)",
      from: `${FROM_ORIGINALS} AND a.active_version_id = a.original_version_id`, args,
    },
  ];
}

/** Before the edit. `edited` is version 0's metadata as it becomes, made of `values`. */
export function originalUserMetaEdited(assetId: string, values: string, edited: (column: string, param: string) => string): EventDraft {
  return {
    ...asset, type: "asset.version.updated", data: `json_object(${ORIGINAL_REF}, 'fields', json_array('userMeta'))`,
    from: `FROM assets a WHERE a.id = ?1 AND a.original_version_id IS NOT NULL AND a.original_deleted_at IS NULL
             AND COALESCE(a.original_user_meta, '{}') IS NOT ${edited("a.original_user_meta", "?2")}`,
    args: [assetId, values],
  };
}

/** Set version 0's metadata. Does nothing for an ID that is not a version 0. */
export function originalUserMetaSteps(versionId: string, userMeta: string | null): (SqlStatement | EventDraft)[] {
  return [
    {
      ...asset, type: "asset.version.updated", data: `json_object(${ORIGINAL_REF}, 'fields', json_array('userMeta'))`,
      from: "FROM assets a WHERE a.original_version_id = ?1 AND a.original_deleted_at IS NULL AND a.original_user_meta IS NOT ?2",
      args: [versionId, userMeta],
    },
    {
      sql: "UPDATE assets SET original_user_meta = ?2 WHERE original_version_id = ?1 AND original_deleted_at IS NULL",
      args: [versionId, userMeta],
    },
  ];
}

// ---------------------------------------------------------------------------
// Deleting a version
// ---------------------------------------------------------------------------

// A version that can be served for good. One that declared a hash which is
// still being checked can be rejected, so it does not count as the version
// that stays.
const SETTLED = "(integrity IS NOT 'pending' OR sha256 IS NULL)";

// An older release rewrites a row without the columns it does not know, so
// `original_deleted_at` can be gone. No other row is verified without a hash.
export const ORIGINAL_GONE = "(a.original_deleted_at IS NOT NULL OR (a.integrity IS 'verified' AND a.sha256 IS NULL))";

const LAST_LATER_VERSION =
  `SELECT 1 FROM assets AS a JOIN asset_versions AS v ON v.asset_id = a.id
    WHERE a.id = ?1 AND v.id = ?2 AND ${ORIGINAL_GONE}
      AND NOT EXISTS (SELECT 1 FROM asset_versions WHERE asset_id = ?1 AND id <> ?2 AND ${SETTLED})`;

const ORIGINAL = "FROM assets WHERE id = ?1 AND original_version_id = ?2 AND original_deleted_at IS NULL";
const LAST_ORIGINAL =
  `SELECT 1 ${ORIGINAL} AND NOT EXISTS (SELECT 1 FROM asset_versions WHERE asset_id = ?1 AND ${SETTLED})`;
const ORIGINAL_IN_USE =
  `SELECT 1 ${ORIGINAL} AND EXISTS (
     SELECT 1 FROM jobs WHERE asset_id = ?1 AND version_id IS NULL
        AND type = 'archive-extraction' AND status IN ('pending', 'running'))`;

// D1 has no interactive transaction, so a refusal is a NULL that the NOT NULL
// `filename` does not take: it fails the statement and the batch it is in.
const refuseIf = (condition: string, version: AssetVersion): SqlStatement => ({
  sql: `UPDATE assets SET filename = NULL WHERE id = ?1 AND EXISTS (${condition})`,
  args: [version.assetId, version.id],
});

/** First in a delete's batch, which fails as a whole when the version may not go. */
export function deleteGuards(version: AssetVersion): SqlStatement[] {
  return version.version === 0
    ? [refuseIf(LAST_ORIGINAL, version), refuseIf(ORIGINAL_IN_USE, version)]
    : [refuseIf(LAST_LATER_VERSION, version)];
}

/** Why a delete's batch failed, or null when it was not one of `deleteGuards`. */
export async function deleteRefusal(db: SqlClient, version: AssetVersion): Promise<Error | null> {
  const args = [version.assetId, version.id];
  if (await queryFirst(db, version.version === 0 ? LAST_ORIGINAL : LAST_LATER_VERSION, args)) return new LastVersionError(version.id);
  if (version.version === 0 && await queryFirst(db, ORIGINAL_IN_USE, args)) return new OriginalInUseError(version.id);
  return null;
}

/**
 * The highest number the asset has given out, which no later upload gets.
 * Raised when a version is added, because an older release deletes without
 * raising it, and when one is deleted, because an older release may have added it.
 */
export function raiseVersionMarkStatement(assetId: string): SqlStatement {
  return {
    sql: `UPDATE assets SET version_mark = MAX(version_mark, COALESCE((SELECT MAX(version) FROM asset_versions WHERE asset_id = ?1), 0))
           WHERE id = ?1`,
    args: [assetId],
  };
}

/**
 * Delete version 0 and keep the asset. Each statement holds only while the
 * original is there and the last one ends that, so the usage, the blob
 * reference and the cleanup are each settled once, whatever is repeated.
 */
export function deleteOriginalSteps(
  version: AssetVersion, usageScopes: string[], cleanup: PendingPrefix[], now: number,
): (SqlStatement | EventDraft)[] {
  const ids = [version.assetId, version.id];
  const blob = `(SELECT blob_key ${ORIGINAL})`;
  return [
    ...originalsRemoved([version.id]),
    ...usageScopes.map((scope): SqlStatement => ({
      sql: `UPDATE storage_usage SET total_size = MAX(0, total_size - (SELECT size ${ORIGINAL})), updated_at = ?4
             WHERE scope = ?3 AND EXISTS (SELECT 1 ${ORIGINAL})`,
      args: [...ids, scope, now],
    })),
    { sql: `UPDATE blob_refs SET ref_count = MAX(0, ref_count - 1), updated_at = ?3 WHERE key = ${blob}`, args: [...ids, now] },
    { sql: `UPDATE blob_refs SET zero_since = ?3 WHERE ref_count = 0 AND zero_since IS NULL AND key = ${blob}`, args: [...ids, now] },
    ...cleanup.map(({ prefix, queuedAt }): SqlStatement => ({
      sql: `INSERT INTO cleanup_pending (prefix, created_at) SELECT ?3, ?4 ${ORIGINAL} ${CLEANUP_REQUEUE}`,
      args: [...ids, prefix, queuedAt],
    })),
    // The URL that uploaded it can still write its key until it expires. The key
    // of a file named `v` is in no cleanup prefix, so this record is what removes it.
    classicRetireForOriginalStatement(version.id, classicRetirement({ ...version, id: version.assetId }, now), now),
    // Verified without a hash is what `ORIGINAL_GONE` looks for, and keeps the hash backfill away.
    {
      sql: `UPDATE assets
               SET original_deleted_at = ?3, size = 0, blob_key = NULL, sha256 = NULL, integrity = 'verified',
                   active_version_id = CASE WHEN active_version_id = ?2 THEN NULL ELSE active_version_id END
             WHERE id = ?1 AND original_version_id = ?2 AND original_deleted_at IS NULL`,
      args: [...ids, now],
    },
  ];
}

// ---------------------------------------------------------------------------
// SqlOriginalVersionStore
// ---------------------------------------------------------------------------

const MAY_SHARE_PREFIX =
  `(EXISTS (SELECT 1 FROM asset_versions AS v
             WHERE v.asset_id = a.id AND v.type = 'archive' AND v.status IS NOT NULL AND v.created_at < ?1)
    OR EXISTS (SELECT 1 FROM jobs AS j
                WHERE j.asset_id = a.id AND j.version_id IS NOT NULL AND j.type = 'archive-extraction' AND j.created_at < ?1))`;

const ASSIGNABLE = `a.original_version_id IS NULL AND NOT ${MAY_SHARE_PREFIX} AND NOT ${ORIGINAL_GONE}`;

export class SqlOriginalVersionStore implements OriginalVersionStore {
  constructor(private db: SqlClient, private events = EventRecorder.off(db)) {}

  async assign(limit: number, sharedPrefixBefore: number): Promise<number> {
    const rows = await queryAll(
      this.db, `SELECT a.id FROM assets AS a WHERE ${ASSIGNABLE} ORDER BY a.created_at LIMIT ?2`, [sharedPrefixBefore, limit],
    );
    if (rows.length === 0) return 0;
    const given = rows.map((row) => ({ asset: String(row.id), version: generateId() }));
    // Checked again, since a row may have changed after it was read.
    const [{ rowsAffected }] = await this.events.batch([
      {
        sql: `UPDATE assets AS a SET original_version_id = g.version, original_user_meta = a.user_meta
                FROM (SELECT json_extract(value, '$.asset') AS asset, json_extract(value, '$.version') AS version FROM json_each(?2)) AS g
               WHERE a.id = g.asset AND ${ASSIGNABLE}`,
        args: [sharedPrefixBefore, JSON.stringify(given)],
      },
      originalsCreated(given.map(({ version }) => version)),
    ]);
    return rowsAffected;
  }

  async countSkipped(sharedPrefixBefore: number): Promise<number> {
    const row = await queryFirst(
      this.db, `SELECT COUNT(*) AS n FROM assets AS a WHERE a.original_version_id IS NULL AND ${MAY_SHARE_PREFIX}`, [sharedPrefixBefore],
    );
    return Number(row?.n ?? 0);
  }

  async undo(limit: number): Promise<number> {
    const rows = await queryAll(
      this.db, "SELECT original_version_id AS id FROM assets WHERE original_version_id IS NOT NULL AND original_deleted_at IS NULL LIMIT ?1", [limit],
    );
    if (rows.length === 0) return 0;
    const versionIds = rows.map((row) => String(row.id));
    const [{ rowsAffected }] = await this.events.batch([
      ...originalsRemoved(versionIds),
      {
        sql: `UPDATE assets
                 SET active_version_id = CASE WHEN active_version_id = original_version_id THEN NULL ELSE active_version_id END,
                     original_version_id = NULL, original_user_meta = NULL
               WHERE original_version_id IN (SELECT value FROM json_each(?1)) AND original_deleted_at IS NULL`,
        args: [JSON.stringify(versionIds)],
      },
    ]);
    return rowsAffected;
  }
}
