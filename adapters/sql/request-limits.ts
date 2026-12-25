import type { LimitGrant, LimitResult, LimitRule, RequestLimits } from "../../core/limits/port";
import type { SqlClient } from "../../core/sql/port";

// The count and the check are one statement, so concurrent requests cannot
// pass the limit together. A refused request writes nothing and returns no row.
// A window whose requests were all refunded starts again with the next one.
const TAKE_SQL =
  `INSERT INTO request_limits (key, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start <= ?3 OR count = 0 THEN ?2 ELSE window_start END
       WHERE window_start <= ?3 OR count < ?4
     RETURNING window_start`;

export class SqlRequestLimits implements RequestLimits {
  constructor(private db: SqlClient) {}

  async take({ key, limit, windowMs }: LimitRule, now: number): Promise<LimitResult> {
    const [taken, current] = await this.db.batch([
      { sql: TAKE_SQL, args: [key, now, now - windowMs, limit] },
      { sql: "SELECT window_start FROM request_limits WHERE key = ?1", args: [key] },
    ]);
    if (taken.rows.length > 0) {
      return { ok: true, grant: { key, windowStart: Number(taken.rows[0].window_start) } };
    }
    const opensAt = Number(current.rows[0].window_start) + windowMs;
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((opensAt - now) / 1000)) };
  }

  async refund({ key, windowStart }: LimitGrant): Promise<void> {
    await this.db.execute(
      "UPDATE request_limits SET count = count - 1 WHERE key = ?1 AND window_start = ?2 AND count > 0",
      [key, windowStart],
    );
  }

  async purge(before: number): Promise<number> {
    const { rowsAffected } = await this.db.execute("DELETE FROM request_limits WHERE window_start < ?1", [before]);
    return rowsAffected;
  }
}
