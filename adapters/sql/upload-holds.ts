/**
 * What unfinished uploads hold of the room under a quota (ADR-004, Quotas).
 *
 * An upload has one row per limited scope, from its start. The row counts only
 * while the upload is unfinished, which its own row says. So the write that
 * ends an upload, whichever it is, ends its hold, and a row left behind blocks
 * nothing.
 */
import type { SqlClient, SqlResult, SqlStatement } from "../../core/sql/port";
import { limitedScopes, QuotaExceeded, type LimitedScope, type StorageQuotas } from "../../core/usage/quota";
import { queryAll } from "./helpers";

/** Its condition is that of the index, word for word: SQLite refuses the statement otherwise. By itself it would read the phase, which can be large. */
const UNFINISHED = `EXISTS (
  SELECT 1 FROM compat_uploads INDEXED BY idx_compat_uploads_unfinished WHERE id = h.upload AND json_extract(phase, '$.state') IN ('open', 'committing'))`;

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

const usedBytes = (scope: string) => `COALESCE((SELECT total_size FROM storage_usage WHERE scope = ${scope}), 0)`;

/** What is stored and held in each of `limited`, without what `upload` holds. */
async function bytesIn(db: SqlClient, limited: LimitedScope[], upload?: string): Promise<(of: LimitedScope) => number> {
  const rows = await queryAll(
    db,
    `SELECT value AS scope, ${usedBytes("value")} + ${heldBytes("value", "?2")} AS used FROM json_each(?1)`,
    [JSON.stringify(limited.map((l) => l.scope)), upload ?? null],
  );
  const used = new Map(rows.map((row) => [row.scope, Number(row.used)]));
  return ({ scope }) => used.get(scope) ?? 0;
}

/** The first of `limited` that `size` more bytes would take over its limit. `upload` is the one they belong to. */
export async function scopeWithoutRoom(db: SqlClient, limited: LimitedScope[], size: number, upload?: string): Promise<LimitedScope | null> {
  const used = await bytesIn(db, limited, upload);
  return limited.find((l) => used(l) + size > l.limit) ?? null;
}

/** How the errors of SQLite and of D1 name the column that refused. */
const REFUSAL = "constraint failed: upload_holds.bytes";

export class UploadHolds {
  constructor(private db: SqlClient, private quotas: StorageQuotas) {}

  /** The statements that start the hold of `upload` once its row is there, and drop holds that have ended. */
  open(upload: string, scopes: string[]): SqlStatement[] {
    const limited = JSON.stringify(limitedScopes(this.quotas, scopes).map((l) => l.scope));
    if (limited === "[]") return [];
    return [
      { sql: `DELETE FROM upload_holds AS h WHERE h.scope IN (SELECT value FROM json_each(?1)) AND NOT ${UNFINISHED}`, args: [limited] },
      {
        sql: `INSERT INTO upload_holds (scope, upload, bytes)
                SELECT value, ?2, 0 FROM json_each(?1) WHERE EXISTS (SELECT 1 FROM compat_uploads WHERE id = ?2)`,
        args: [limited, upload],
      },
    ];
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
    const over = `${usedBytes("upload_holds.scope")} + ${heldBytes("upload_holds.scope", "?1")} + ${STORED} > ${limit}`;
    const sealed = "CASE WHEN EXISTS (SELECT 1 FROM compat_uploads WHERE id = ?1 AND json_extract(phase, '$.state') = 'committing') THEN bytes ELSE 0 END";
    const raise: SqlStatement = {
      // Without a limit, as after a quota was removed, the comparison is NULL and refuses nothing.
      sql: `UPDATE upload_holds SET bytes = CASE WHEN ${STORED} > bytes AND ${over} THEN NULL ELSE MAX(${STORED}, ${sealed}) END WHERE upload = ?1`,
      args: [upload, project, workspace, anonymous],
    };
    try {
      return await this.db.batch([...steps, raise]);
    } catch (error) {
      if (!String(error).includes(REFUSAL)) throw error;
      // The hold is gone when the upload has ended since. That does not make the refusal uncertain.
      const full = await this.fullest(upload).catch(() => undefined);
      throw new QuotaExceeded(full?.kind ?? "project");
    }
  }

  /** The scope of `upload` with the least room, which is the one that a refusal is about. */
  private async fullest(upload: string): Promise<LimitedScope | undefined> {
    const held = await queryAll(this.db, "SELECT scope FROM upload_holds WHERE upload = ?1", [upload]);
    const limited = limitedScopes(this.quotas, held.map((row) => String(row.scope)));
    const used = await bytesIn(this.db, limited, upload);
    return limited.sort((a, b) => a.limit - used(a) - (b.limit - used(b)))[0];
  }
}
