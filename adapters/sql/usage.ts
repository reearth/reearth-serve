import type { SqlClient, SqlResult, SqlStatement } from "../../core/sql/port";
import { limitedScopes, QuotaExceeded, type LimitedScope, type StorageQuotas } from "../../core/usage/quota";
import type { UsageCorrection, UsageLedger } from "../../core/usage/reconcile";
import { parseUsageScope, type UsageScopeKind } from "../../core/usage/scope";
import { queryAll, queryFirst } from "./helpers";
import { heldBeside, scopeWithoutRoom, sessionRooms } from "./upload-holds";

// --- Quotas ---

/** The asset or version row a batch inserts, what it adds to `scopes`, and the unfinished upload it ends. */
export type CountedWrite = { table: "assets" | "asset_versions"; id: string; size: number; scopes: string[] | undefined; upload?: string };

/** Throws `QuotaExceeded` when `size` more bytes, those of `upload` if given, do not fit now. The write checks again. */
export async function admitUsage(db: SqlClient, quotas: StorageQuotas, scopes: string[], size: number, upload?: string): Promise<void> {
  const limited = limitedScopes(quotas, scopes);
  if (limited.length === 0) return;
  const full = await scopeWithoutRoom(db, limited, size, upload);
  if (full) throw new QuotaExceeded(full.kind);
}

/** The same for a session that declares `size` bytes. Returns the most that it can hold, null without a quota. */
export async function admitSession(db: SqlClient, quotas: StorageQuotas, scopes: string[], size: number): Promise<number | null> {
  const limited = limitedScopes(quotas, scopes);
  if (limited.length === 0) return null;
  const rooms = await sessionRooms(db, limited);
  const full = rooms.find(({ room }) => size > room);
  if (full) throw new QuotaExceeded(full.kind);
  return Math.min(...rooms.map(({ room }) => room));
}

/**
 * Runs `steps`, which insert `write` and raise its counters, and rolls
 * them all back when a counter and what unfinished uploads hold end over its
 * quota. The upload that `write` ends holds nothing any more by then.
 *
 * A batch cannot branch, so the last statements set such a counter to NULL,
 * which its NOT NULL constraint refuses. They act only when the row is there:
 * a publish that lost its hold inserts nothing and must not report a quota.
 */
export async function batchWithinQuota<Step>(
  db: SqlClient, run: (steps: (Step | SqlStatement)[]) => Promise<SqlResult[]>,
  quotas: StorageQuotas, write: CountedWrite, steps: Step[],
): Promise<SqlResult[]> {
  const limited = limitedScopes(quotas, write.scopes ?? []);
  if (limited.length === 0) return run(steps);
  const guards = limited.map(({ scope, limit }) => ({
    sql: `UPDATE storage_usage SET total_size = NULL
            WHERE scope = ?1 AND total_size + ${heldBeside("?1")} > ?2 AND EXISTS (SELECT 1 FROM ${write.table} WHERE id = ?3)`,
    args: [scope, limit, write.id],
  }));
  try {
    return await run([...steps, ...guards]);
  } catch (error) {
    const full = await refusedBy(db, limited, write).catch(() => null);
    throw full ? new QuotaExceeded(full.kind) : error;
  }
}

/**
 * Tells a quota refusal from any other failure by reading the counters again,
 * not by the driver's wording. A row that is there means the batch, or an
 * earlier one, did apply. If space was freed since, the original error stands
 * and a retry succeeds.
 */
async function refusedBy(db: SqlClient, limited: LimitedScope[], write: CountedWrite): Promise<LimitedScope | null> {
  if (await queryFirst(db, `SELECT 1 FROM ${write.table} WHERE id = ?1`, [write.id])) return null;
  return scopeWithoutRoom(db, limited, write.size, write.upload);
}

// --- Recount ---

const PASS_NAME = "storage-usage";

/** Per kind: which assets a scope holds, and whether the scope still exists. ?2 is its ID. */
const SCOPE_SQL: Record<UsageScopeKind, { owned: string; exists: string }> = {
  project: {
    owned: "project_id = ?2",
    exists: "EXISTS (SELECT 1 FROM projects WHERE id = ?2)",
  },
  // With an external directory a workspace is only ever a project's workspace_id.
  workspace: {
    owned: "project_id IN (SELECT id FROM projects WHERE workspace_id = ?2)",
    exists: "(EXISTS (SELECT 1 FROM projects WHERE workspace_id = ?2) OR EXISTS (SELECT 1 FROM workspaces WHERE id = ?2))",
  },
  anonymous: { owned: "project_id IS NULL", exists: "(?2 IS NULL)" },
};

function recountSql({ owned, exists }: { owned: string; exists: string }): string {
  return `WITH owned AS MATERIALIZED (SELECT id, size FROM assets WHERE ${owned}),
       actual AS (
         SELECT (SELECT COALESCE(SUM(size), 0) FROM owned)
              + (SELECT COALESCE(SUM(size), 0) FROM asset_versions WHERE asset_id IN (SELECT id FROM owned)) AS size,
                (SELECT COUNT(*) FROM owned) AS assets
       )
     INSERT INTO storage_usage (scope, total_size, asset_count, updated_at)
       SELECT ?1, size, assets, ?3 FROM actual
        WHERE ${exists} AND (assets > 0 OR EXISTS (SELECT 1 FROM storage_usage WHERE scope = ?1))
     ON CONFLICT (scope) DO UPDATE
       SET total_size = excluded.total_size, asset_count = excluded.asset_count, updated_at = excluded.updated_at
       WHERE total_size <> excluded.total_size OR asset_count <> excluded.asset_count
     RETURNING total_size, asset_count`;
}

export class SqlUsageLedger implements UsageLedger {
  constructor(private db: SqlClient) {}

  async listScopes(after: string, limit: number): Promise<string[]> {
    const rows = await queryAll(
      this.db,
      `SELECT scope FROM (
         SELECT 'anonymous' AS scope
         UNION SELECT 'project:' || id FROM projects
         UNION SELECT 'workspace:' || workspace_id FROM projects WHERE workspace_id IS NOT NULL
         UNION SELECT scope FROM storage_usage
       ) WHERE scope > ?1 ORDER BY scope LIMIT ?2`,
      [after, limit],
    );
    return rows.map((row) => String(row.scope));
  }

  async recount(scope: string, now: number): Promise<UsageCorrection | null> {
    const parsed = parseUsageScope(scope);
    if (!parsed) return null;
    const sql = SCOPE_SQL[parsed.kind];
    const id = parsed.kind === "anonymous" ? null : parsed.id;
    // The first read is only for the log; the counter is never written from it.
    const [before, recounted, removed] = await this.db.batch([
      { sql: "SELECT total_size, asset_count FROM storage_usage WHERE scope = ?1", args: [scope] },
      { sql: recountSql(sql), args: [scope, id, now] },
      { sql: `DELETE FROM storage_usage WHERE scope = ?1 AND NOT ${sql.exists}`, args: [scope, id] },
    ]);
    const after = recounted.rows[0];
    if (!after && removed.rowsAffected === 0) return null;
    const change = (column: string) => Number(after?.[column] ?? 0) - Number(before.rows[0]?.[column] ?? 0);
    return { size: change("total_size"), assets: change("asset_count") };
  }

  async strandedAssets(): Promise<{ assets: number; size: number }> {
    const row = await queryFirst(
      this.db,
      `WITH stranded AS (
         SELECT id, size FROM assets AS a
          WHERE project_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM projects WHERE id = a.project_id)
       )
       SELECT (SELECT COUNT(*) FROM stranded) AS assets,
              (SELECT COALESCE(SUM(size), 0) FROM stranded)
            + (SELECT COALESCE(SUM(size), 0) FROM asset_versions WHERE asset_id IN (SELECT id FROM stranded)) AS size`,
    );
    return { assets: Number(row?.assets ?? 0), size: Number(row?.size ?? 0) };
  }

  async loadPass(): Promise<string | null> {
    const row = await queryFirst(this.db, "SELECT state FROM maintenance_state WHERE name = ?1", [PASS_NAME]);
    return row ? String(row.state) : null;
  }

  async savePass(state: string, now: number): Promise<void> {
    await this.db.execute(
      `INSERT INTO maintenance_state (name, state, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (name) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      [PASS_NAME, state, now],
    );
  }
}
