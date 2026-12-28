import type {
  ImportAttempt, ImportCheck, ImportSettlement, ImportState, ImportStore, ImportSummary, Tombstone, TombstoneStore,
} from "../../core/compat/import-store";
import { placeOf } from "../../core/compat/mount-rule";
import { archiveContentOf, buried, hiding } from "../../core/compat/tombstones";
import type { BucketName, CompatBucket, ObjectKey } from "../../core/compat/model";
import type { NewNotice, Notice, NoticeSettlement, NoticeStore } from "../../core/compat/notice-store";
import type { BindingKey, ClaimToken } from "../../core/compat/repository";
import { ARCHIVE_EXTENSIONS } from "../../core/compat/entry-names";
import type { Row, SqlClient, SqlStatement, SqlValue } from "../../core/sql/port";
import { queryAll, queryFirst } from "./helpers";

/** Whether a tombstone in the JSON array `list` (`[{ scope, key }]`) exists for the bucket `bucket`. */
const covered = (bucket: string, list: string) => `EXISTS (
  SELECT 1 FROM json_each(${list}) AS t JOIN compat_tombstones AS d
      ON d.bucket = ${bucket} AND d.key = json_extract(t.value, '$.key') AND d.scope = json_extract(t.value, '$.scope'))`;

export class SqlTombstoneStore implements TombstoneStore {
  constructor(private readonly db: SqlClient) {}

  async add(bucket: BucketName, tombstones: Tombstone[], now: number): Promise<void> {
    await this.db.execute(
      `INSERT OR IGNORE INTO compat_tombstones (bucket, key, scope, deleted_at)
         SELECT ?1, json_extract(value, '$.key'), json_extract(value, '$.scope'), ?3 FROM json_each(?2)`,
      [bucket, JSON.stringify(tombstones), now],
    );
  }

  async addIfUnbound({ name, mount, upstream }: CompatBucket, key: ObjectKey, folderAsset: string | null, now: number): Promise<boolean> {
    const result = await this.db.execute(
      `INSERT OR IGNORE INTO compat_tombstones (bucket, key, scope, deleted_at)
         SELECT ?1, json_extract(value, '$.key'), json_extract(value, '$.scope'), ?3 FROM json_each(?2)
         WHERE NOT EXISTS (SELECT 1 FROM compat_bindings WHERE bucket = ?1 AND (key = ?4 OR (key = ?5 AND asset_id IS NULL)))
           AND (SELECT asset_id FROM compat_bindings WHERE bucket = ?1 AND key = ?5) IS ?6
           AND EXISTS (SELECT 1 FROM compat_buckets WHERE name = ?1 AND upstream = ?8)
           AND NOT ${covered("?1", "?7")}`,
      [name, JSON.stringify(buried(mount, key)), now, key, placeOf(mount, key)?.folder ?? null, folderAsset, JSON.stringify(hiding(mount, key)), upstream],
    );
    return result.rowsAffected > 0;
  }

  async covers(bucket: BucketName, tombstones: Tombstone[]): Promise<boolean> {
    return (await queryFirst(this.db, `SELECT 1 AS hit WHERE ${covered("?1", "?2")}`, [bucket, JSON.stringify(tombstones)])) !== null;
  }

  async buried(bucket: BucketName, keys: ObjectKey[]): Promise<Set<ObjectKey>> {
    const rows = await queryAll(
      this.db,
      `SELECT d.key FROM json_each(?2) AS t JOIN compat_tombstones AS d ON d.bucket = ?1 AND d.key = t.value AND d.scope = 'object'`,
      [bucket, JSON.stringify(keys)],
    );
    return new Set(rows.map((row) => row.key as ObjectKey));
  }
}

const IS_DUE = "state IN ('queued', 'running') AND next_at <= ?1";
const DUE = `bucket = (
    SELECT b.name FROM compat_buckets AS b
     WHERE EXISTS (SELECT 1 FROM compat_imports AS i WHERE i.bucket = b.name AND ${IS_DUE})
     ORDER BY b.import_turn ASC, b.name ASC LIMIT 1)
  AND ${IS_DUE} ORDER BY next_at ASC, key ASC LIMIT 1`;
const HELD = "bucket = ?1 AND key = ?2 AND state = 'running' AND asset_id = ?3";
const heldArgs = ({ bucket, key, assetId }: ImportAttempt): SqlValue[] => [bucket, key, assetId];

export class SqlImportStore implements ImportStore {
  constructor(private readonly db: SqlClient) {}

  async enqueue(bucket: BucketName, keys: ObjectKey[], now: number, retry: boolean): Promise<void> {
    await this.db.execute(
      `INSERT INTO compat_imports (bucket, key, state, next_at, created_at, updated_at)
         SELECT ?1, value, 'queued', ?3, ?3, ?3 FROM json_each(?2)
          WHERE EXISTS (SELECT 1 FROM compat_buckets WHERE name = ?1)
       ON CONFLICT (bucket, key) DO ${retry
    ? `UPDATE SET state = 'queued', attempts = 0, error_code = NULL, next_at = excluded.next_at, updated_at = excluded.updated_at
         WHERE compat_imports.state IN ('failed', 'skipped')`
    : "NOTHING"}`,
      [bucket, JSON.stringify(keys), now],
    );
  }

  async claim(now: number, until: number, assetId: string) {
    const row = await queryFirst(
      this.db,
      `UPDATE compat_imports
          SET state = 'running', attempts = attempts + 1, next_at = ?2, abandoned_id = COALESCE(abandoned_id, asset_id), asset_id = ?3, updated_at = ?1
        WHERE rowid = (SELECT rowid FROM compat_imports WHERE ${DUE})
        RETURNING bucket, key, attempts, abandoned_id`,
      [now, until, assetId],
    );
    if (!row) return null;
    await this.db.execute(
      "UPDATE compat_buckets SET import_turn = MAX(?2, (SELECT MAX(import_turn) FROM compat_buckets) + 1) WHERE name = ?1", [row.bucket as string, now],
    );
    return {
      attempt: { bucket: row.bucket as BucketName, key: row.key as ObjectKey, attempts: Number(row.attempts), assetId },
      abandoned: row.abandoned_id as string | null,
    };
  }

  async removed(attempt: ImportAttempt): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(`UPDATE compat_imports SET abandoned_id = NULL WHERE ${HELD}`, heldArgs(attempt));
    return rowsAffected > 0;
  }

  async renew(attempt: ImportAttempt, until: number): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(`UPDATE compat_imports SET next_at = ?4 WHERE ${HELD}`, [...heldArgs(attempt), until]);
    return rowsAffected > 0;
  }

  async bind(
    attempt: ImportAttempt, hold: { key: BindingKey; token: ClaimToken },
    { upstream, unless, verifiedBy, now }: { upstream: string; unless: Tombstone[]; verifiedBy: ImportCheck; now: number },
  ): Promise<boolean> {
    const [, done] = await this.db.batch([
      {
        sql: `UPDATE compat_bindings SET asset_id = ?3
               WHERE bucket = ?1 AND key = ?4 AND claim_token = ?5 AND asset_id IS NULL
                 AND EXISTS (SELECT 1 FROM compat_imports WHERE ${HELD})
                 AND EXISTS (SELECT 1 FROM compat_buckets WHERE name = ?1 AND upstream = ?6)
                 AND NOT ${covered("?1", "?7")}`,
        args: [...heldArgs(attempt), hold.key, hold.token, upstream, JSON.stringify(unless)],
      },
      {
        sql: `UPDATE compat_imports SET state = 'done', error_code = NULL, verified_by = ?5, updated_at = ?6
               WHERE ${HELD} AND EXISTS (SELECT 1 FROM compat_bindings WHERE bucket = ?1 AND key = ?4 AND asset_id = ?3)`,
        args: [...heldArgs(attempt), hold.key, verifiedBy, now],
      },
    ]);
    return done.rowsAffected > 0;
  }

  async settle(attempt: ImportAttempt, settlement: ImportSettlement, now: number): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(
      `UPDATE compat_imports SET state = ?4, error_code = ?5, next_at = ?6, asset_id = NULL, updated_at = ?7 WHERE ${HELD}`,
      [...heldArgs(attempt), settlement.state, settlement.error, settlement.state === "queued" ? settlement.nextAt : now, now],
    );
    return rowsAffected > 0;
  }

  async stateOf(bucket: BucketName, key: ObjectKey): Promise<ImportState | null> {
    const row = await queryFirst(this.db, "SELECT state FROM compat_imports WHERE bucket = ?1 AND key = ?2", [bucket, key]);
    return row ? row.state as ImportState : null;
  }

  async importedAs(bucket: BucketName, key: ObjectKey, assetId: string): Promise<boolean> {
    return (await queryFirst(
      this.db, "SELECT 1 AS hit FROM compat_imports WHERE bucket = ?1 AND key = ?2 AND state = 'done' AND asset_id = ?3", [bucket, key, assetId],
    )) !== null;
  }

  async summary(bucket: BucketName, failures: number): Promise<ImportSummary> {
    const [counted, failed] = await this.db.batch([
      { sql: "SELECT state, COUNT(*) AS n FROM compat_imports WHERE bucket = ?1 GROUP BY state", args: [bucket] },
      {
        sql: `SELECT key, error_code, attempts, updated_at FROM compat_imports WHERE bucket = ?1 AND state = 'failed'
               ORDER BY updated_at DESC, key ASC LIMIT ?2`,
        args: [bucket, failures],
      },
    ]);
    const counts = { queued: 0, running: 0, done: 0, skipped: 0, failed: 0 };
    for (const row of counted.rows) counts[row.state as ImportState] = Number(row.n);
    return {
      counts,
      failures: failed.rows.map((row) => ({
        key: row.key as string, error: row.error_code as string | null, attempts: Number(row.attempts), updatedAt: Number(row.updated_at),
      })),
    };
  }
}

const NOTICE_COLUMNS = "object_ref, asset_id, bucket, key, message_id, attempts, created_at";

/** Runs in the batch that makes the version owe a notice, or by itself before the version is written. */
export function insertNotice({ objectRef, assetId, bucket, key }: NewNotice, now: number): SqlStatement {
  return {
    sql: `INSERT INTO compat_notices (object_ref, asset_id, bucket, key, message_id, state, next_at, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?6, ?4, 'pending', ?5, ?5, ?5) ON CONFLICT (object_ref) DO UPDATE
              SET state = 'pending', attempts = 0, error_code = NULL, next_at = excluded.next_at, updated_at = excluded.updated_at
              WHERE compat_notices.state = 'dropped'`,
    args: [objectRef, assetId, bucket, crypto.randomUUID(), now, key],
  };
}

export class SqlNoticeStore implements NoticeStore {
  constructor(private readonly db: SqlClient) {}

  async add(notice: NewNotice, now: number): Promise<void> {
    const { sql, args } = insertNotice(notice, now);
    await this.db.execute(sql, args);
  }

  async claim(now: number, until: number): Promise<Notice | null> {
    const [row] = await queryAll(
      this.db,
      `UPDATE compat_notices SET attempts = attempts + 1, next_at = ?2, updated_at = ?1
         WHERE object_ref IN (SELECT object_ref FROM compat_notices WHERE state = 'pending' AND next_at <= ?1 ORDER BY next_at ASC, object_ref ASC LIMIT 1)
         RETURNING ${NOTICE_COLUMNS}`,
      [now, until],
    );
    return row ? parseNotice(row) : null;
  }

  async settle({ objectRef, attempts }: Notice, settlement: NoticeSettlement, now: number): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(
      `UPDATE compat_notices SET state = ?3, outcome = ?4, error_code = ?5, next_at = ?6, updated_at = ?7, attempts = ?8
         WHERE object_ref = ?1 AND attempts = ?2 AND state = 'pending'`,
      [
        objectRef, attempts, settlement.state === "waiting" ? "pending" : settlement.state,
        settlement.state === "sent" ? settlement.outcome : null,
        settlement.state === "sent" ? null : settlement.error,
        "nextAt" in settlement ? settlement.nextAt : now, now,
        settlement.state === "waiting" ? 0 : attempts,
      ],
    );
    return rowsAffected > 0;
  }
}

function parseNotice(row: Row): Notice {
  return {
    objectRef: row.object_ref as string, assetId: row.asset_id as string, bucket: row.bucket as BucketName, key: row.key as ObjectKey,
    messageId: row.message_id as string, attempts: Number(row.attempts), createdAt: Number(row.created_at),
  };
}

/**
 * The tombstones of the keys that name an asset, before its bindings go: the
 * key itself, or a mounted folder's original, and for an archive the names its
 * content has. Only a mounted folder's keys are ever looked up by those.
 */
export function buryAsset(asset: { id: string; filename: string }, now: number): SqlStatement {
  const named = (key: string, scope: Tombstone["scope"], and: string, join = "") =>
    `SELECT b.bucket, ${key}, '${scope}', ?2 FROM compat_bindings AS b JOIN compat_buckets AS k ON k.name = b.bucket${join}
             WHERE b.asset_id = ?1 AND k.upstream IS NOT NULL${and}`;
  // The extensions are rows of one term, because D1 takes at most five terms.
  const names = [
    named("CASE b.binding WHEN 'folder' THEN b.key || ?3 ELSE b.key END", "object", ""),
    named("b.key || ?4", "folder", " AND b.binding = 'folder' AND ?4 IS NOT NULL"),
    named(
      "substr(b.key, 1, length(b.key) - length(e.value)) || '/'", "folder",
      " AND b.binding = 'object' AND b.key GLOB '*[^/]' || e.value", " JOIN json_each(?5) AS e",
    ),
  ];
  return {
    sql: `INSERT OR IGNORE INTO compat_tombstones (bucket, key, scope, deleted_at)\n            ${names.join("\n            UNION ALL ")}`,
    args: [asset.id, now, asset.filename, archiveContentOf(asset.filename), JSON.stringify(ARCHIVE_EXTENSIONS)],
  };
}

export function dropUpstreamRows(where: string, args: SqlValue[]): SqlStatement[] {
  return ["compat_tombstones", "compat_imports", "compat_notices"].map((table) => ({ sql: `DELETE FROM ${table} WHERE ${where}`, args }));
}
