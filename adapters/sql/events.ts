import { newActorId, SYSTEM_ACTOR, EVENT_RENAMES, EVENT_SCHEMA_VERSION, type Actor, type EventType } from "../../core/event/model";
import { LEFT_OUT_PERIOD_MS, MAX_OPEN_DELIVERIES_PER_PROJECT } from "../../core/webhook/model";
import type { SqlClient, SqlResult, SqlStatement, SqlValue } from "../../core/sql/port";

/**
 * An event described by the row it is about (ADR-007 §1).
 *
 * The recorder turns it into `INSERT ... SELECT ... <from>`, so an event exists
 * only if `from` finds a row: a write that changes nothing records nothing, and
 * a demo asset, whose `project_id` is null, records nothing.
 */
export type EventDraft = {
  type: EventType;
  system?: true;
  /** SQL expressions over `from`. `data` must build a JSON object. */
  projectId: string;
  assetId: string;
  data: string;
  /** `FROM ... WHERE ...`. The WHERE is required. Binds `?1` to `?n` from `args`. */
  from: string;
  args: SqlValue[];
};

type Step = SqlStatement | EventDraft;

const isDraft = (step: Step): step is EventDraft => "from" in step;

export type EventRecorderOptions = {
  /** Also write a delivery row for every endpoint that wants the event. */
  webhooks: boolean;
  /** Called after a commit that owes at least one delivery. */
  wake?: () => Promise<void>;
};

/**
 * Writes rows and the events that describe them in one atomic batch.
 *
 * A draft takes effect at its place in the list: put it before a statement to
 * describe the row as it was, after it to describe the row as it became.
 */
export class EventRecorder {
  constructor(
    private readonly db: SqlClient,
    private readonly options: EventRecorderOptions | null,
    private readonly actor: Actor = SYSTEM_ACTOR,
  ) {}

  /** Writes rows and records nothing. For a store built without an event log. */
  static off(db: SqlClient): EventRecorder {
    return new EventRecorder(db, null);
  }

  as(actor: Actor): EventRecorder {
    return new EventRecorder(this.db, this.options, actor);
  }

  /** Results of the plain statements only, in their own order. */
  async batch(steps: Step[]): Promise<SqlResult[]> {
    const now = Date.now();
    const statements: SqlStatement[] = [];
    const plain: number[] = [];
    const deliveries: number[] = [];
    for (const step of steps) {
      if (!isDraft(step)) {
        plain.push(statements.push(step) - 1);
      } else if (this.options) {
        const idPrefix = newEventIdPrefix(now);
        statements.push(...eventStatements(step, step.system ? SYSTEM_ACTOR : this.actor, idPrefix, now));
        if (this.options.webhooks) deliveries.push(statements.push(deliveryStatement(idPrefix, now)) - 1);
      }
    }
    const results = await this.db.batch(statements);
    if (deliveries.some((index) => results[index].rows.some((row) => row.state === "pending"))) await this.wake();
    return plain.map((index) => results[index]);
  }

  private async wake(): Promise<void> {
    try {
      await this.options?.wake?.();
    } catch (e) {
      // The delivery rows are committed, so the scheduled sweep sends them.
      console.warn("Waking the webhook sender failed; the next sweep will send:", e instanceof Error ? e.message : e);
    }
  }
}

/** The first 24 of an event ID's 32 hex digits. SQL adds the rest, since one draft can match several rows. */
function newEventIdPrefix(now: number): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, "0"));
  return `evt_${now.toString(16).padStart(12, "0")}${random.join("")}`;
}

function eventStatements(draft: EventDraft, actor: Actor, idPrefix: string, now: number): SqlStatement[] {
  const statements: SqlStatement[] = [];
  const bind = binder(draft.args);
  let actorId: string;
  switch (actor.type) {
    case "user": {
      const upsert = binder(draft.args);
      statements.push({
        sql: `INSERT INTO event_actors (id, project_id, user_id, created_at, last_used_at)
              SELECT DISTINCT ${upsert.add(newActorId())}, ${draft.projectId}, ${upsert.add(actor.userId)}, ${upsert.add(now)}, ${upsert.add(now)}
              ${draft.from} AND ${draft.projectId} IS NOT NULL
              ON CONFLICT (project_id, user_id) DO UPDATE SET last_used_at = MAX(last_used_at, excluded.last_used_at)`,
        args: upsert.args,
      });
      actorId = `(SELECT id FROM event_actors WHERE project_id = ${draft.projectId} AND user_id = ${bind.add(actor.userId)})`;
      break;
    }
    case "service":
      actorId = bind.add(actor.id);
      break;
    case "system":
      actorId = "NULL";
      break;
  }
  statements.push({
    sql: `INSERT INTO events (id, type, schema_version, project_id, asset_id, timestamp, actor_type, actor_id, data)
          SELECT ${bind.add(idPrefix)} || lower(hex(randomblob(4))), ${bind.add(draft.type)}, ${bind.add(EVENT_SCHEMA_VERSION)},
                 ${draft.projectId}, ${draft.assetId}, ${bind.add(now)}, ${bind.add(actor.type)}, ${actorId}, ${draft.data}
          ${draft.from} AND ${draft.projectId} IS NOT NULL`,
    args: bind.args,
  });
  return statements;
}

function binder(initial: SqlValue[]) {
  const args = [...initial];
  return { args, add: (value: SqlValue) => `?${args.push(value)}` };
}

/** SQL twin of `matchesFilter` in `core/event/model.ts`. */
const alternateName = `CASE e.type ${Array.from(EVENT_RENAMES, ([old, current]) =>
  `WHEN '${old}' THEN '${current}' WHEN '${current}' THEN '${old}'`).join(" ")} END`;

function matchesName(name: string): string {
  return `f.value = ${name} OR (substr(f.value, -2) = '.*' AND substr(${name}, 1, length(f.value) - 1) = substr(f.value, 1, length(f.value) - 1))`;
}

export const ENDPOINT_WANTS_EVENT_SQL =
  `EXISTS (SELECT 1 FROM json_each(w.events) f
            WHERE f.value = '*' OR ${matchesName("e.type")} OR ${matchesName(alternateName)})`;

/**
 * One pending delivery for each endpoint that wants an event. The limit is looked at
 * once for each event, so a project can go over it by the deliveries of a few events.
 * Above it one `dead` row for each endpoint and period counts what was left out.
 * The `+` keeps SQLite from reading the whole table in the order of `seq`.
 */
function deliveryStatement(idPrefix: string, now: number): SqlStatement {
  return {
    sql: `INSERT INTO webhook_deliveries
            (id, endpoint_id, project_id, event_id, event_type, kind, replay, state, attempts, next_attempt_at, error, left_out, created_at, updated_at)
          WITH full AS MATERIALIZED (
            SELECT t.project_id FROM (SELECT DISTINCT project_id FROM events WHERE id >= ?1 AND id < ?2) t
             WHERE EXISTS (SELECT 1 FROM webhook_deliveries o WHERE o.project_id = t.project_id AND o.state = 'pending'
                            LIMIT 1 OFFSET ${MAX_OPEN_DELIVERIES_PER_PROJECT - 1})
          ), wanted AS (
            SELECT e.seq, e.id AS event_id, e.type, e.project_id, w.id AS endpoint_id, e.project_id IN (SELECT project_id FROM full) AS left_out
              FROM events e JOIN webhook_endpoints w ON w.project_id = e.project_id AND w.enabled = 1
             WHERE e.id >= ?1 AND e.id < ?2 AND ${ENDPOINT_WANTS_EVENT_SQL}
          )
          SELECT CASE WHEN left_out THEN 'whd_left_out_' || endpoint_id || '_' || CAST(?4 AS INTEGER) ELSE 'whd_' || lower(hex(randomblob(16))) END,
                 endpoint_id, project_id, event_id, type, 'event', 0, CASE WHEN left_out THEN 'dead' ELSE 'pending' END, 0, ?3,
                 CASE WHEN left_out THEN 'project_limit' END, left_out, ?3, ?3
            FROM wanted WHERE 1 = 1 ORDER BY +seq
          ON CONFLICT (id) DO UPDATE SET left_out = left_out + 1, updated_at = excluded.updated_at
          RETURNING state`,
    args: [idPrefix, `${idPrefix}g`, now, Math.floor(now / LEFT_OUT_PERIOD_MS)],
  };
}
