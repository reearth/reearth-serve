/**
 * What unfinished uploads hold of the room under a quota (ADR-004, Quotas).
 *
 * An upload has one row per limited scope, from its start. It is an upload of
 * the storage-compatible API, or a session, named by the key it reserved in the
 * ledger. The row counts only while the upload is unfinished, which its record
 * in `compat_uploads` or `blob_refs` says. So the write that ends an upload,
 * whichever it is, ends its hold, and a row left behind blocks nothing.
 */
import type { SqlClient, SqlResult, SqlStatement } from "../../core/sql/port";
import type { ExpiredUpload } from "../../core/blob/repository";
import { limitedScopes, QuotaExceeded, type LimitedScope, type ReservedRoom, type StorageQuotas } from "../../core/usage/quota";
import { queryAll, queryFirst } from "./helpers";

/** Its first condition is that of the index, word for word: SQLite refuses the statement otherwise. By itself it would read the phase, which can be large. */
const UNFINISHED = `(
  EXISTS (SELECT 1 FROM compat_uploads INDEXED BY idx_compat_uploads_unfinished
           WHERE id = h.upload AND json_extract(phase, '$.state') IN ('open', 'committing'))
  OR EXISTS (SELECT 1 FROM blob_refs WHERE key = h.upload AND state IN ('uploading', 'cancelled', 'deleting')))`;

/** What the upload ?1 has stored: its parts, or the bytes received in order. */
const STORED = `COALESCE((
  SELECT MAX(
      (SELECT COALESCE(SUM(size), 0) FROM compat_upload_parts WHERE upload_id = u.id),
      COALESCE(json_extract(u.phase, '$.received'), 0), COALESCE(json_extract(u.phase, '$.size'), 0))
    FROM compat_uploads AS u WHERE u.id = ?1), 0)`;

/** The bytes that the unfinished uploads of `scope` hold, without those of the upload `except`. Both are SQL. */
export function heldBytes(scope: string, except = "NULL"): string {
  return `(SELECT COALESCE(SUM(h.bytes), 0) FROM upload_holds AS h WHERE h.scope = ${scope} AND h.upload IS NOT ${except} AND ${UNFINISHED})`;
}

/**
 * What a check adds to the counter of `scope`. Anonymous sessions have a limit
 * of their own, as high as the quota: anyone can open one without sending a
 * byte, so they must not decide whether a direct upload fits.
 */
export function heldBeside(scope: string, except?: string): string {
  return `CASE WHEN ${scope} = 'anonymous' THEN 0 ELSE ${heldBytes(scope, except)} END`;
}

const usedBytes = (scope: string) => `COALESCE((SELECT total_size FROM storage_usage WHERE scope = ${scope}), 0)`;

/** One of them holds at most this part of the anonymous quota, rounded up, so that several can be open at once. */
const ANONYMOUS_SESSION_PART = 4;

/** The room that is left for one more session in each of the limited scopes ?1. The LIMIT keeps SQLite from adding it up again at each use of `room`. */
const ROOM_LEFT = `
  SELECT scope, CASE WHEN scope = 'anonymous' THEN MIN(bytes - MAX(used, held), (bytes + ${ANONYMOUS_SESSION_PART - 1}) / ${ANONYMOUS_SESSION_PART}) ELSE bytes - used - held END AS room
    FROM (SELECT l.scope, l.bytes, ${usedBytes("l.scope")} AS used, ${heldBytes("l.scope")} AS held
            FROM (SELECT json_extract(value, '$.scope') AS scope, json_extract(value, '$.limit') AS bytes FROM json_each(?1)) AS l) LIMIT -1`;

/** The first of `limited` that `size` more bytes would take over its limit. `upload` is the one they belong to. */
export async function scopeWithoutRoom(db: SqlClient, limited: LimitedScope[], size: number, upload?: string): Promise<LimitedScope | null> {
  const rows = await queryAll(
    db,
    `SELECT value AS scope, ${usedBytes("value")} + ${heldBeside("value", "?2")} AS used FROM json_each(?1)`,
    [JSON.stringify(limited.map((l) => l.scope)), upload ?? null],
  );
  const used = new Map(rows.map((row) => [row.scope, Number(row.used)]));
  return limited.find(({ scope, limit }) => (used.get(scope) ?? 0) + size > limit) ?? null;
}

/** The bytes that one more session can hold in each of `limited`. */
export async function sessionRooms(db: SqlClient, limited: LimitedScope[]): Promise<(LimitedScope & { room: number })[]> {
  const rows = await queryAll(db, ROOM_LEFT, [JSON.stringify(limited)]);
  const rooms = new Map(rows.map((row) => [row.scope, Number(row.room)]));
  return limited.map((l) => ({ ...l, room: rooms.get(l.scope)! }));
}

/** How the errors of SQLite, D1 and libSQL name the column that refused. */
const REFUSAL = "constraint failed: upload_holds.bytes";

/** Drops the holds of `scopes` that have ended. */
const dropEnded = (scopes: string[]): SqlStatement => ({
  sql: `DELETE FROM upload_holds AS h WHERE h.scope IN (SELECT value FROM json_each(?1)) AND NOT ${UNFINISHED}`,
  args: [JSON.stringify(scopes)],
});

export class UploadHolds {
  constructor(private db: SqlClient, private quotas: StorageQuotas) {}

  /** The statements that start the hold of `upload` once its row is there, and drop holds that have ended. */
  open(upload: string, scopes: string[]): SqlStatement[] {
    const limited = limitedScopes(this.quotas, scopes).map((l) => l.scope);
    if (limited.length === 0) return [];
    return [
      dropEnded(limited),
      {
        sql: `INSERT INTO upload_holds (scope, upload, bytes)
                SELECT value, ?2, 0 FROM json_each(?1) WHERE EXISTS (SELECT 1 FROM compat_uploads WHERE id = ?2)`,
        args: [JSON.stringify(limited), upload],
      },
    ];
  }

  /**
   * The statements that take `room` for the reserved `key`, once it is recorded.
   * They fail the batch when it is not there.
   */
  take(key: string, room: ReservedRoom): SqlStatement[] {
    const limited = limitedScopes(this.quotas, room.usageScopes);
    if (limited.length === 0) return [];
    return [
      dropEnded(limited.map((l) => l.scope)),
      {
        sql: `INSERT INTO upload_holds (scope, upload, bytes)
                SELECT scope, ?2, CASE WHEN room >= ?3 THEN MIN(room, ?4) END FROM (${ROOM_LEFT})
                 WHERE EXISTS (SELECT 1 FROM blob_refs WHERE key = ?2 AND state = 'uploading')`,
        args: [JSON.stringify(limited), key, room.exact ? room.bytes : 1, room.bytes],
      },
    ];
  }

  /**
   * For the batch in which the sweep takes the keys that `keys` selects from
   * ?1, before it does. A `retired` key holds nothing any more, and its row
   * would count again once the key is `deleting`. Runs without a quota too,
   * since one can be set before the object is deleted.
   */
  dropRetired(keys: string, param: string): SqlStatement {
    return {
      sql: `DELETE FROM upload_holds WHERE upload IN (SELECT key FROM blob_refs WHERE key IN (${keys}) AND state = 'retired')`,
      args: [param],
    };
  }

  private get unlimited(): boolean {
    return Object.values(this.quotas).every((quota) => quota === null);
  }

  /**
   * The reserved keys that hold room and whose links expired at `before` or
   * earlier. In no order, so that uploads that cannot be ended yet do not keep
   * the others waiting.
   */
  async expired(before: number, limit: number): Promise<ExpiredUpload[]> {
    if (this.unlimited) return [];
    const rows = await queryAll(
      this.db,
      `SELECT key, zero_since FROM blob_refs
         WHERE state IN ('uploading', 'cancelled') AND ref_count = 0 AND zero_since <= ?1 AND EXISTS (SELECT 1 FROM upload_holds WHERE upload = blob_refs.key)
         ORDER BY RANDOM() LIMIT ?2`,
      [before, limit],
    );
    return rows.map((row) => ({ key: String(row.key), expiredAt: Number(row.zero_since) }));
  }

  /**
   * Runs `steps`, which change what `upload` has stored, and then brings its
   * hold up to date. All are rolled back when it holds more than before and
   * that takes a scope over its quota.
   *
   * A batch cannot branch, so the last step then sets NULL, which the column
   * refuses. The database names that column in its error, so a refusal is told
   * apart from a failure that leaves open whether the steps applied. An upload
   * that began before a quota was set has no hold.
   *
   * A commit drops the parts it does not use from the record, while their bytes
   * stay until it is done. So the hold of a sealed upload does not shrink.
   */
  async batch(steps: SqlStatement[], upload: string): Promise<SqlResult[]> {
    const { project, workspace, anonymous } = this.quotas;
    if (project === null && workspace === null && anonymous === null) return this.db.batch(steps);
    const limit = "CASE WHEN scope LIKE 'project:%' THEN ?2 WHEN scope LIKE 'workspace:%' THEN ?3 ELSE ?4 END";
    const over = `${usedBytes("upload_holds.scope")} + ${heldBeside("upload_holds.scope", "?1")} + ${STORED} > ${limit}`;
    const sealed = "CASE WHEN EXISTS (SELECT 1 FROM compat_uploads WHERE id = ?1 AND json_extract(phase, '$.state') = 'committing') THEN bytes ELSE 0 END";
    const raise: SqlStatement = {
      // Without a limit, as after a quota was removed, the comparison is NULL and refuses nothing.
      sql: `UPDATE upload_holds SET bytes = CASE WHEN ${STORED} > bytes AND ${over} THEN NULL ELSE MAX(${STORED}, ${sealed}) END WHERE upload = ?1`,
      args: [upload, project, workspace, anonymous],
    };
    try {
      return await this.db.batch([...steps, raise]);
    } catch (error) {
      const scopes = () => queryAll(this.db, "SELECT scope FROM upload_holds WHERE upload = ?1", [upload]);
      throw await this.refusal(error, async () => (await scopes()).map((row) => String(row.scope)));
    }
  }

  /** What a failed batch of this class throws: `QuotaExceeded` when it was refused for room in one of `scopes`, or its own error. */
  async refusal(error: unknown, scopes: () => Promise<string[]>): Promise<unknown> {
    if (!String(error).includes(REFUSAL)) return error;
    // The hold is gone when the upload has ended since. That does not make the refusal uncertain.
    const full = await scopes().then((held) => this.fullest(limitedScopes(this.quotas, held))).catch(() => undefined);
    return new QuotaExceeded(full?.kind ?? "project");
  }

  /** The scope with the least room, which is the one that a refusal is about. */
  private async fullest(limited: LimitedScope[]): Promise<LimitedScope | undefined> {
    const row = await queryFirst(this.db, `SELECT scope FROM (${ROOM_LEFT}) ORDER BY room LIMIT 1`, [JSON.stringify(limited)]);
    return limited.find(({ scope }) => scope === row?.scope);
  }
}
