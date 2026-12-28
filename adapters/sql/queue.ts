import type { JobQueue, QueueMessage } from "../../core/queue/port";
import type { SqlClient, SqlStatement } from "../../core/sql/port";

/**
 * Longer than one message should take, and shorter than the half hour after
 * which the cron queues a silent job again.
 */
const LEASE_SECONDS = 25 * 60;
const MAX_DEAD = 100;

/**
 * `JobQueue` backed by a SQL outbox table (ADR-012 §4).
 *
 * The stand-in for Cloudflare Queues where there is no queue service: `send`
 * inserts a row, and a periodic drain (the Node runtime's cron) claims the due
 * rows and hands them to the very same consumer functions the Cloudflare queue
 * handler calls.
 *
 * A claim is a lease: it counts an attempt and hides the row until the lease
 * ends. A message whose process died comes back then, so like Cloudflare's queue
 * this one delivers at least once, and a consumer may see a message twice.
 *
 * The attempt count also names the claim. What an earlier holder still has to
 * say about a message matches no row once somebody else has claimed it.
 *
 * `ack` and `retry` are synchronous by port contract, so they are buffered and
 * written by `flush()` after the handler returns.
 *
 * Requires `adapters/sql/migrations/0001_create_queue_and_kv.sql`.
 */
export class SqlJobQueue<T> implements JobQueue<T> {
  /** The last bodies that ran out of attempts (Cloudflare would DLQ these). */
  readonly dead: T[] = [];

  private readonly maxAttempts: number;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly pending = new Set<SqlStatement>();
  /**
   * The messages that a handler of this process works on, by their ID. `ends`
   * holds each end of the lease that was sent to the database, answered or not. It
   * goes once it is over and a later one is written.
   */
  private readonly held = new Map<string, { attempts: number; ends: number[] }>();

  constructor(
    private readonly db: SqlClient,
    private readonly queue: string,
    options: { maxAttempts?: number; leaseSeconds?: number; now?: () => number } = {},
  ) {
    this.maxAttempts = options.maxAttempts ?? 5;
    this.leaseMs = (options.leaseSeconds ?? LEASE_SECONDS) * 1000;
    this.now = options.now ?? (() => Date.now());
  }

  async send(message: T, options?: { delaySeconds?: number }): Promise<void> {
    const now = this.now();
    await this.db.execute(
      "INSERT INTO queue_messages (id, queue, body, attempts, available_at, created_at) VALUES (?, ?, ?, 0, ?, ?)",
      [crypto.randomUUID(), this.queue, JSON.stringify(message), now + (options?.delaySeconds ?? 0) * 1000, now],
    );
  }

  /** Claims up to `limit` due messages. */
  async receive(limit = 50): Promise<QueueMessage<T>[]> {
    // What an earlier flush could not write.
    await this.flush();
    const now = this.now();
    const until = now + this.leaseMs;
    const [exhausted, claimed] = await this.db.batch([
      {
        // Its last holder never settled it, so it may be what stops the process.
        sql: "DELETE FROM queue_messages WHERE queue = ? AND available_at <= ? AND attempts >= ? RETURNING body, attempts",
        args: [this.queue, now, this.maxAttempts],
      },
      {
        sql: `UPDATE queue_messages SET attempts = attempts + 1, available_at = ? WHERE id IN (
                SELECT id FROM queue_messages
                WHERE queue = ? AND available_at <= ?
                ORDER BY available_at ASC, rowid ASC
                LIMIT ?
              ) RETURNING id, body, attempts, rowid AS position`,
        args: [until, this.queue, now, limit],
      },
    ]);
    for (const row of exhausted.rows) this.bury(JSON.parse(String(row.body)) as T, Number(row.attempts));
    // RETURNING promises no order.
    return claimed.rows
      .sort((a, b) => Number(a.position) - Number(b.position))
      .map((row) => this.toMessage(String(row.id), JSON.parse(String(row.body)) as T, Number(row.attempts), until));
  }

  /**
   * Starts the lease of every message that is still being handled anew. It only
   * replaces an end of that lease, because it may reach the database after the
   * retry that set the row's time. A retry takes no such end as its time.
   */
  async renew(): Promise<void> {
    const now = this.now();
    const until = now + this.leaseMs;
    const held = [...this.held];
    await this.db.batch(held.map(([id, { attempts, ends }]) => {
      const args = [until, id, attempts, JSON.stringify(ends)];
      ends.push(until);
      return { sql: "UPDATE queue_messages SET available_at = ? WHERE id = ? AND attempts = ? AND available_at IN (SELECT value FROM json_each(?))", args };
    }));
    // The rows have this end or a later one. An end that is not over yet stays,
    // because an earlier renewal may still look for it when a retry picks its time.
    for (const [, claim] of held) claim.ends = claim.ends.filter((end) => end >= now);
  }

  /** Writes what the handlers decided. If that fails, it is kept for the next call. */
  async flush(): Promise<void> {
    const statements = [...this.pending];
    if (statements.length === 0) return;
    await this.db.batch(statements);
    for (const statement of statements) this.pending.delete(statement);
  }

  /** Messages still queued, claimed ones included. For diagnostics and tests. */
  async depth(): Promise<number> {
    const { rows } = await this.db.execute(
      "SELECT COUNT(*) AS n FROM queue_messages WHERE queue = ?",
      [this.queue],
    );
    return Number(rows[0]?.n ?? 0);
  }

  private toMessage(id: string, body: T, attempts: number, until: number): QueueMessage<T> {
    let settled = false;
    const claim = { attempts, ends: [until] };
    this.held.set(id, claim);
    const settle = (sql: string, args: SqlStatement["args"]) => {
      if (settled) throw new Error("queue message settled twice");
      settled = true;
      if (this.held.get(id) === claim) this.held.delete(id);
      this.pending.add({ sql, args });
    };
    const remove = () => settle("DELETE FROM queue_messages WHERE id = ? AND attempts = ?", [id, attempts]);
    return {
      body,
      attempts,
      ack: remove,
      retry: (options?: { delaySeconds?: number }) => {
        if (attempts >= this.maxAttempts) {
          remove();
          this.bury(body, attempts);
          return;
        }
        let due = this.now() + (options?.delaySeconds ?? 0) * 1000;
        while (claim.ends.includes(due)) due++;
        settle("UPDATE queue_messages SET available_at = ? WHERE id = ? AND attempts = ?", [due, id, attempts]);
      },
    };
  }

  private bury(body: T, attempts: number): void {
    this.dead.push(body);
    if (this.dead.length > MAX_DEAD) this.dead.shift();
    console.error(`Queue ${this.queue}: gave up after ${attempts} attempts on ${JSON.stringify(idsOf(body))}`);
  }
}

/** Names the work without the file names a body may hold. */
function idsOf(body: unknown): object {
  return Object.fromEntries(Object.entries(Object(body)).filter(([name]) => /^id$|Id$/.test(name)));
}
