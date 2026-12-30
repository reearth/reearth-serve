import type { Actor, EndpointField, EventType } from "../../core/event/model";
import { currentEventName, SYSTEM_ACTOR } from "../../core/event/model";
import type { Row, SqlClient, SqlStatement, SqlValue } from "../../core/sql/port";
import {
  DISABLE_AFTER_FAILURES, DISABLE_AFTER_MS, ENDPOINTS_PER_PROJECT, MANUAL_DELIVERIES_PER_MINUTE, MAX_REPLAY,
  type DeliveryError, type DeliveryKind, type DeliveryState, type DisabledReason, type WebhookDelivery, type WebhookEndpoint,
} from "../../core/webhook/model";
import type {
  ClaimedDelivery, DeliveryStatus, EndpointPatch, ListedDelivery, ManualRefusal, NewEndpoint, Outbound,
  ReplaySelection, Settlement, WebhookStore,
} from "../../core/webhook/repository";
import type { SealedSecret, SecretOwner } from "../../core/webhook/secret";
import type { EventDraft, EventRecorder } from "./events";
import { webhookChanged, webhookDisabled, webhookUpdated } from "./event-drafts";
import { decodeCursor, encodeCursor, queryAll, queryFirst } from "./helpers";
import { toEvent } from "./event-store";
import { claimStatements, releaseExpiredStatement, stillWanted } from "./webhooks-claim";

const ENDPOINT_COLUMNS =
  "id, project_id, url, description, events, enabled, disabled_reason, consecutive_failures, failing_since, " +
  "previous_secret_until, created_at, updated_at";
/** Owed to an endpoint that was disabled since. The schedule has yet to mark it `dead`, but nothing sends it any more. */
const endedByDisabling = (delivery?: string) => `(state = 'pending' AND NOT ${stillWanted(delivery)})`;
const DELIVERY_COLUMNS =
  "id, endpoint_id, project_id, event_id, event_type, kind, replay, state, attempts, next_attempt_at, " +
  "http_status, error, duration_ms, left_out, created_at, updated_at";

const STATES: Record<DeliveryStatus, DeliveryState[]> = {
  pending: ["pending", "sending"], succeeded: ["succeeded"], failed: ["dead"],
};

export class SqlWebhookStore implements WebhookStore {
  /** `events` writes through the same `db`. */
  constructor(private readonly db: SqlClient, private readonly events: EventRecorder) {}

  async create(e: NewEndpoint, actor: Actor): Promise<"created" | "too_many" | "project_gone"> {
    const now = Date.now();
    const [inserted] = await this.events.as(actor).batch([
      {
        sql: `INSERT INTO webhook_endpoints (id, project_id, url, description, events, secret, created_at, updated_at)
              SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7
               WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?2)
                 AND (SELECT COUNT(*) FROM webhook_endpoints WHERE project_id = ?2) < ?8`,
        args: [e.id, e.projectId, e.url, e.description, JSON.stringify(e.events), e.secret, now, ENDPOINTS_PER_PROJECT],
      },
      webhookChanged("webhook.created", e.id),
    ]);
    if (inserted.rowsAffected > 0) return "created";
    return await queryFirst(this.db, "SELECT 1 AS found FROM projects WHERE id = ?1", [e.projectId]) ? "too_many" : "project_gone";
  }

  async list(projectId: string): Promise<WebhookEndpoint[]> {
    const rows = await queryAll(
      this.db, `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE project_id = ?1 ORDER BY created_at, id`, [projectId],
    );
    return rows.map(parseEndpoint);
  }

  async find(projectId: string, id: string): Promise<WebhookEndpoint | null> {
    const row = await queryFirst(
      this.db, `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE id = ?1 AND project_id = ?2`, [id, projectId],
    );
    return row && parseEndpoint(row);
  }

  async update(projectId: string, id: string, patch: EndpointPatch, fields: EndpointField[], actor: Actor): Promise<void> {
    const args: SqlValue[] = [id, projectId, Date.now()];
    const set = ["updated_at = ?3"];
    const assign = (column: string, value: SqlValue) => set.push(`${column} = ?${args.push(value)}`);
    if (patch.url !== undefined) assign("url", patch.url);
    if (patch.url !== undefined || patch.enabled) set.push("consecutive_failures = 0", "failing_since = NULL");
    if (patch.description !== undefined) assign("description", patch.description);
    if (patch.events !== undefined) assign("events", JSON.stringify(patch.events));
    if (patch.enabled !== undefined) {
      assign("enabled", patch.enabled ? 1 : 0);
      assign("disabled_reason", patch.enabled ? null : "manual");
      if (!patch.enabled) set.push(`ended_before = ${endedBefore("webhook_endpoints", "?3")}`);
    }
    await this.events.as(actor).batch([
      { sql: `UPDATE webhook_endpoints SET ${set.join(", ")} WHERE id = ?1 AND project_id = ?2`, args },
      inProject(webhookUpdated(id, fields), projectId),
    ]);
  }

  async rotateSecret(projectId: string, id: string, secret: SealedSecret, previousUntil: number, actor: Actor): Promise<void> {
    await this.events.as(actor).batch([
      {
        sql: `UPDATE webhook_endpoints SET previous_secret = secret, previous_secret_until = ?4, secret = ?3, updated_at = ?5
               WHERE id = ?1 AND project_id = ?2`,
        args: [id, projectId, secret, previousUntil, Date.now()],
      },
      inProject(webhookUpdated(id, ["secret"]), projectId),
    ]);
  }

  async delete(projectId: string, id: string, actor: Actor): Promise<boolean> {
    const [deleted] = await this.events.as(actor).batch([
      inProject(webhookChanged("webhook.deleted", id), projectId),
      { sql: "DELETE FROM webhook_endpoints WHERE id = ?1 AND project_id = ?2", args: [id, projectId] },
    ]);
    return deleted.rowsAffected > 0;
  }

  async listDeliveries(
    projectId: string, endpointId: string, query: { status?: DeliveryStatus; limit: number; cursor?: string },
  ): Promise<ListedDelivery> {
    const args: SqlValue[] = [endpointId, projectId, query.limit + 1];
    const where = ["endpoint_id = ?1", "project_id = ?2"];
    if (query.status) where.push(`CASE WHEN ${endedByDisabling()} THEN 'dead' ELSE state END IN (SELECT value FROM json_each(?${args.push(JSON.stringify(STATES[query.status]))}))`);
    const from = query.cursor === undefined ? null : decodeCursor(query.cursor);
    if (from) where.push(`(created_at, id) < (?${args.push(from.createdAt)}, ?${args.push(from.id)})`);
    const rows = await queryAll(
      this.db,
      `SELECT ${DELIVERY_COLUMNS}, ${endedByDisabling()} AS ended FROM webhook_deliveries WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?3`,
      args,
    );
    const deliveries = rows.slice(0, query.limit).map((row): WebhookDelivery => {
      const delivery = parseDelivery(row);
      return Number(row.ended) === 1 ? { ...delivery, state: "dead", error: "endpoint_disabled" } : delivery;
    });
    const last = deliveries[deliveries.length - 1];
    return rows.length > query.limit ? { deliveries, cursor: encodeCursor(last.createdAt, last.id) } : { deliveries };
  }

  async createTest(endpoint: SecretOwner, delivery: { eventId: string; eventType: EventType }): Promise<WebhookDelivery | ManualRefusal> {
    const made = await this.insertManual(endpoint, "test", "SELECT ?5 AS event_id, ?6 AS event_type, 0 AS replay, 0 AS seq", [
      delivery.eventId, delivery.eventType,
    ]);
    return typeof made === "string" ? made : made[0];
  }

  async replay(endpoint: SecretOwner, selection: ReplaySelection): Promise<WebhookDelivery[] | ManualRefusal> {
    const source = "eventIds" in selection
      ? { where: "e.id IN (SELECT value FROM json_each(?5))", arg: JSON.stringify(selection.eventIds) }
      : {
        // The newest delivery of the event to this endpoint, so a second call goes on where the first stopped.
        where: `e.id IN (SELECT d.event_id FROM webhook_deliveries d
                          WHERE d.endpoint_id = ?1 AND (d.state = 'dead' OR ${endedByDisabling("d")}) AND d.kind <> 'test' AND d.created_at >= ?5
                            AND NOT EXISTS (SELECT 1 FROM webhook_deliveries n
                                             WHERE n.event_id = d.event_id AND n.endpoint_id = d.endpoint_id AND n.replay > d.replay))`,
        arg: selection.failedSince,
      };
    return this.insertManual(endpoint, "replay", `
      SELECT e.id AS event_id, e.type AS event_type, e.seq AS seq,
             (SELECT COALESCE(MAX(replay), 0) + 1 FROM webhook_deliveries r WHERE r.event_id = e.id AND r.endpoint_id = ?1) AS replay
        FROM events e WHERE e.project_id = ?2 AND ${source.where} ORDER BY e.seq LIMIT ${MAX_REPLAY}`, [source.arg]);
  }

  /** `picked` selects event_id, event_type, replay and seq, with `?1` the endpoint, `?2` the project and its own values from `?5`. */
  private async insertManual(
    { endpointId, projectId }: SecretOwner, kind: DeliveryKind, picked: string, args: SqlValue[],
  ): Promise<WebhookDelivery[] | ManualRefusal> {
    const now = Date.now();
    const recent = "(SELECT COUNT(*) FROM webhook_deliveries WHERE project_id = ?2 AND kind <> 'event' AND created_at > ?3 - 60000)";
    const enabled = "(SELECT enabled FROM webhook_endpoints WHERE id = ?1 AND project_id = ?2)";
    const bound = [endpointId, projectId, now, kind, ...args];
    const [state, inserted] = await this.db.batch([
      {
        sql: `WITH picked AS (${picked})
              SELECT ${enabled} AS enabled, ${recent} + (SELECT COUNT(*) FROM picked) > ${MANUAL_DELIVERIES_PER_MINUTE} AS limited, ?4 AS kind`,
        args: bound,
      },
      {
        sql: `INSERT INTO webhook_deliveries
                (id, endpoint_id, project_id, event_id, event_type, kind, replay, state, attempts, next_attempt_at, created_at, updated_at)
              SELECT 'whd_' || lower(hex(randomblob(16))), ?1, ?2, p.event_id, p.event_type, ?4, p.replay, 'pending', 0, ?3, ?3, ?3
                FROM (${picked}) p
               WHERE ${enabled} = 1 AND ${recent} + (SELECT COUNT(*) FROM (${picked})) <= ${MANUAL_DELIVERIES_PER_MINUTE}
               ORDER BY p.seq
              RETURNING ${DELIVERY_COLUMNS}`,
        args: bound,
      },
    ]);
    if (state.rows[0].enabled === null) return "not_found";
    if (!state.rows[0].enabled) return "disabled";
    if (state.rows[0].limited) return "rate_limited";
    return inserted.rows.map(parseDelivery);
  }

  async releaseExpired(now: number): Promise<number[]> {
    const [{ rows }] = await this.db.batch([releaseExpiredStatement(now)]);
    return rows.filter((row) => row.state === "pending").map((row) => Number(row.next_attempt_at));
  }

  async claim(now: number, limit: number, slowLimit = limit): Promise<ClaimedDelivery[]> {
    const leaseToken = crypto.randomUUID();
    const [claimed] = await this.db.batch(claimStatements(now, limit, slowLimit, leaseToken));
    return claimed.rows.map((row) => ({
      id: String(row.id),
      endpointId: String(row.endpoint_id),
      projectId: String(row.project_id),
      eventId: String(row.event_id),
      eventType: currentEventName(String(row.event_type)) as EventType,
      kind: row.kind as DeliveryKind,
      attempts: Number(row.attempts),
      createdAt: Number(row.created_at),
      slow: Number(row.slow) === 1,
      leaseToken,
    }));
  }

  async outbound(delivery: ClaimedDelivery, now: number): Promise<Outbound | null> {
    const [endpoints, events] = await this.db.batch([
      {
        sql: `SELECT url, secret, CASE WHEN previous_secret_until > ?2 THEN previous_secret END AS previous_secret
                FROM webhook_endpoints WHERE id = ?1 AND enabled = 1 AND ?3 > COALESCE(ended_before, -1)`,
        args: [delivery.endpointId, now, delivery.createdAt],
      },
      {
        sql: `SELECT seq, id, type, schema_version, project_id, timestamp, actor_type, actor_id, data
                FROM events WHERE id = ?1 AND project_id = ?2`,
        args: [delivery.eventId, delivery.projectId],
      },
    ]);
    const [endpoint] = endpoints.rows;
    if (!endpoint) return null;
    return {
      url: String(endpoint.url),
      secret: endpoint.secret as SealedSecret,
      previousSecret: endpoint.previous_secret as SealedSecret | null,
      event: events.rows[0] ? toEvent(events.rows[0]) : null,
    };
  }

  async settle(delivery: ClaimedDelivery, url: string, settlement: Settlement, now: number, slow = false): Promise<void> {
    const lease = [delivery.id, delivery.leaseToken];
    const markSlow = slow ? [{
      // Whatever URL it has by now, or changing it during each attempt would be a way around the mark.
      sql: `UPDATE webhook_endpoints AS w SET slow_at = ?4 WHERE w.id = ?1 AND ${held("?2", "?3")}`,
      args: [delivery.endpointId, ...lease, now],
    }] : [];
    if (settlement.result === "succeeded") {
      await this.db.batch([
        ...markSlow,
        {
          sql: `UPDATE webhook_endpoints AS w SET consecutive_failures = 0, failing_since = NULL
                 WHERE w.id = ?1 AND w.consecutive_failures > 0 AND w.url = ?4 AND ${held("?2", "?3")}`,
          args: [delivery.endpointId, ...lease, url],
        },
        {
          sql: `UPDATE webhook_deliveries
                   SET state = 'succeeded', http_status = ?3, duration_ms = ?4, error = NULL, updated_at = ?5, lease_token = NULL, lease_until = NULL
                 WHERE id = ?1 AND lease_token = ?2`,
          args: [...lease, settlement.httpStatus, settlement.durationMs, now],
        },
      ]);
      return;
    }

    const { endpointId } = delivery;
    const reason = settlement.gone ? "gone" : "failures";
    const failedTooLong = `w.consecutive_failures >= ${DISABLE_AFTER_FAILURES} AND w.failing_since <= ${now - DISABLE_AFTER_MS}`;
    const guard = `w.url = ?5 AND ${held("?3", "?4")} AND ${settlement.gone ? "1 = 1" : failedTooLong}`;
    const disabled = webhookDisabled(endpointId, reason, guard);
    await this.events.as(SYSTEM_ACTOR).batch([
      ...markSlow,
      ...(settlement.countsAgainstEndpoint ? [
        {
          sql: `UPDATE webhook_endpoints AS w SET consecutive_failures = consecutive_failures + 1, failing_since = COALESCE(failing_since, ?4)
                 WHERE w.id = ?1 AND w.url = ?5 AND ${held("?2", "?3")}`,
          args: [endpointId, ...lease, now, url],
        },
        { ...disabled, args: [...disabled.args, ...lease, url] },
        {
          sql: `UPDATE webhook_endpoints AS w SET enabled = 0, disabled_reason = ?2, ended_before = ${endedBefore("w", "?6")}, updated_at = ?6 WHERE w.id = ?1 AND w.enabled = 1 AND ${guard}`,
          args: [endpointId, reason, ...lease, url, now],
        },
      ] : []),
      {
        sql: `UPDATE webhook_deliveries
                 SET state = CASE WHEN ?3 IS NOT NULL AND ${stillWanted()} THEN 'pending' ELSE 'dead' END,
                     next_attempt_at = COALESCE(?3, next_attempt_at),
                     error = CASE WHEN ?3 IS NULL OR ?4 OR ${stillWanted()} THEN ?5 ELSE 'endpoint_disabled' END, http_status = ?6, duration_ms = ?7, updated_at = ?8,
                     lease_token = NULL, lease_until = NULL
               WHERE id = ?1 AND lease_token = ?2`,
        args: [
          ...lease, settlement.retryAt, settlement.gone ? 1 : 0,
          settlement.error, settlement.httpStatus, settlement.durationMs, now,
        ],
      },
    ]);
  }

  async failOwedBefore(before: number, limit: number, now: number): Promise<number> {
    const { sql, args } = failOwedStatement(before, limit, now);
    const { rowsAffected } = await this.db.execute(sql, args);
    return rowsAffected;
  }

  async deleteFinishedBefore(before: number, limit: number): Promise<number> {
    const { rowsAffected } = await this.db.execute(
      `DELETE FROM webhook_deliveries WHERE id IN (
         SELECT id FROM webhook_deliveries WHERE created_at < ?1 AND state IN ('succeeded', 'dead') ORDER BY created_at LIMIT ?2)`,
      [before, limit],
    );
    return rowsAffected;
  }

  /** The `+` keeps SQLite on the index of open deliveries, since the other one also holds every ended row. */
  async endOwedToDisabled(limit: number, now: number): Promise<number> {
    const [ended] = await this.db.batch([
      {
        sql: `UPDATE webhook_deliveries SET state = 'dead', error = 'endpoint_disabled', updated_at = ?2 WHERE id IN (
                SELECT d.id FROM webhook_endpoints w
                 CROSS JOIN webhook_deliveries d ON d.endpoint_id = w.id AND d.state = 'pending' AND +d.created_at <= w.ended_before
                 WHERE w.ended_before IS NOT NULL LIMIT ?1)`,
        args: [limit, now],
      },
      {
        sql: `UPDATE webhook_endpoints AS w SET ended_before = NULL
               WHERE w.ended_before IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.endpoint_id = w.id AND d.state = 'pending' AND +d.created_at <= w.ended_before)
                 AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.endpoint_id = w.id AND d.state = 'sending' AND +d.created_at <= w.ended_before)`,
        args: [],
      },
    ]);
    return ended.rowsAffected;
  }

  /** Open deliveries first, since they count toward the limit of their project. */
  async deleteOrphans(limit: number): Promise<number> {
    const [, { rowsAffected: open }] = await this.db.batch([
      {
        sql: `DELETE FROM webhook_endpoints WHERE id IN (
                SELECT w.id FROM webhook_endpoints w WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = w.project_id) LIMIT ?1)`,
        args: [limit],
      },
      deleteOrphansStatement(limit, "pending"),
    ]);
    if (open >= limit) return open;
    const [rest] = await this.db.batch([deleteOrphansStatement(limit - open, "any")]);
    return open + rest.rowsAffected;
  }

  async forgetPreviousSecrets(now: number): Promise<void> {
    await this.db.execute(
      "UPDATE webhook_endpoints SET previous_secret = NULL, previous_secret_until = NULL WHERE previous_secret_until <= ?1", [now],
    );
  }

  async listSealedWithOtherKeys(activePrefix: string, limit: number) {
    const rows = await queryAll(
      this.db,
      `SELECT id, project_id, secret, previous_secret FROM webhook_endpoints
        WHERE substr(secret, 1, length(?1)) <> ?1 OR substr(previous_secret, 1, length(?1)) <> ?1 ORDER BY random() LIMIT ?2`,
      [activePrefix, limit],
    );
    return rows.map((row) => ({
      endpointId: String(row.id), projectId: String(row.project_id),
      secret: row.secret as SealedSecret, previousSecret: row.previous_secret as SealedSecret | null,
    }));
  }

  async reseal(endpointId: string, from: SealedSecret, to: SealedSecret): Promise<void> {
    await this.db.execute(
      `UPDATE webhook_endpoints
          SET secret = CASE secret WHEN ?2 THEN ?3 ELSE secret END,
              previous_secret = CASE previous_secret WHEN ?2 THEN ?3 ELSE previous_secret END
        WHERE id = ?1`,
      [endpointId, from, to],
    );
  }
}

/** The `+` keeps SQLite off the index on `created_at`, which holds every finished row as well. */
export function failOwedStatement(before: number, limit: number, now: number): SqlStatement {
  return {
    sql: `UPDATE webhook_deliveries SET state = 'dead', error = 'expired', lease_token = NULL, lease_until = NULL, updated_at = ?3
           WHERE id IN (
             SELECT id FROM webhook_deliveries WHERE state = 'pending' AND created_at < ?1
             UNION ALL
             SELECT id FROM webhook_deliveries WHERE state = 'sending' AND lease_until <= ?3 AND +created_at < ?1
             LIMIT ?2)`,
    args: [before, limit, now],
  };
}

/** Whether the sender still holds the delivery. */
function held(id: string, token: string): string {
  return `EXISTS (SELECT 1 FROM webhook_deliveries h WHERE h.id = ${id} AND h.lease_token = ${token})`;
}

/**
 * No earlier than the newest delivery made so far: an event that commits while the
 * disabling is on its way to the database has a later time than `now`.
 */
function endedBefore(endpoint: string, now: string): string {
  return `MAX(${now}, COALESCE(${endpoint}.ended_before, 0),
              COALESCE((SELECT MAX(d.created_at) FROM webhook_deliveries d WHERE d.endpoint_id = ${endpoint}.id), 0))`;
}

/** Steps through the index from one endpoint to the next, as a claim does. */
function deleteOrphansStatement(limit: number, only: "pending" | "any"): SqlStatement {
  const open = only === "pending" ? " AND n.state = 'pending'" : "";
  return {
    sql: `DELETE FROM webhook_deliveries WHERE id IN (
            WITH RECURSIVE owners(endpoint_id) AS (
              SELECT (SELECT MIN(n.endpoint_id) FROM webhook_deliveries n WHERE 1 = 1${open})
              UNION ALL
              SELECT (SELECT MIN(n.endpoint_id) FROM webhook_deliveries n WHERE n.endpoint_id > owners.endpoint_id${open})
                FROM owners WHERE owners.endpoint_id IS NOT NULL
            )
            SELECT n.id FROM owners CROSS JOIN webhook_deliveries n ON n.endpoint_id = owners.endpoint_id${open}
             WHERE NOT EXISTS (SELECT 1 FROM webhook_endpoints w WHERE w.id = owners.endpoint_id) LIMIT ?1)`,
    args: [limit],
  };
}

function inProject(draft: EventDraft, projectId: string): EventDraft {
  return { ...draft, from: `${draft.from} AND w.project_id = ?${draft.args.length + 1}`, args: [...draft.args, projectId] };
}

const orNull = (value: unknown): number | null => (value === null ? null : Number(value));

function parseEndpoint(row: Row): WebhookEndpoint {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    url: String(row.url),
    description: row.description as string | null,
    events: JSON.parse(String(row.events)) as string[],
    enabled: Number(row.enabled) === 1,
    disabledReason: row.disabled_reason as DisabledReason | null,
    consecutiveFailures: Number(row.consecutive_failures),
    failingSince: orNull(row.failing_since),
    previousSecretUntil: orNull(row.previous_secret_until),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function parseDelivery(row: Row): WebhookDelivery {
  return {
    id: String(row.id),
    endpointId: String(row.endpoint_id),
    projectId: String(row.project_id),
    eventId: String(row.event_id),
    eventType: currentEventName(String(row.event_type)) as EventType,
    kind: row.kind as DeliveryKind,
    replay: Number(row.replay),
    state: row.state as DeliveryState,
    attempts: Number(row.attempts),
    nextAttemptAt: Number(row.next_attempt_at),
    httpStatus: orNull(row.http_status),
    error: row.error as DeliveryError | null,
    durationMs: orNull(row.duration_ms),
    leftOut: Number(row.left_out),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
