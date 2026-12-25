import type { SqlStatement } from "../../core/sql/port";
import { DELIVERY_LEASE_MS, MAX_ATTEMPTS, MAX_IN_FLIGHT_PER_ENDPOINT, MAX_IN_FLIGHT_PER_PROJECT, MAX_SLOW_IN_FLIGHT_PER_PROJECT, RETRY_DELAYS_MS, SLOW_FOR_MS } from "../../core/webhook/model";

/**
 * Takes up to `limit` due deliveries in one statement, so two senders never
 * hold the same one. The first statement returns them.
 *
 * `owing` steps through the index from one endpoint to the next, so a long
 * backlog of one endpoint costs nothing. An endpoint and a project never have
 * more than a few deliveries in flight, the project with the fewest goes first,
 * then the endpoint served longest ago, or made longest ago if it never was. So one project with many endpoints that
 * never answer cannot hold back the others.
 *
 * Slow endpoints get fewer places, in their project and in this claim (`slowLimit`),
 * so no number of them takes every place.
 * A delivery that ended with a disabling is not taken. It is due no earlier than it
 * was made, so the first of the two conditions on `ended_before` steps over a long
 * backlog of them in the index.
 * `place` is the turn of a delivery among those of its project and speed, so neither
 * the slow nor the quick endpoints of a project use up the turn of the others.
 */
export function claimStatements(now: number, limit: number, slowLimit: number, leaseToken: string): SqlStatement[] {
  const slow = (endpoint: string) => `COALESCE(${endpoint}.slow_at > ${now - SLOW_FOR_MS}, 0)`;
  return [
    {
      sql: `UPDATE webhook_deliveries
               SET state = 'sending', attempts = attempts + 1, lease_token = ?1, lease_until = ?3, updated_at = ?2
             WHERE state = 'pending' AND id IN (
               WITH RECURSIVE owing(endpoint_id) AS (
                 SELECT MIN(endpoint_id) FROM webhook_deliveries WHERE state = 'pending'
                 UNION ALL
                 SELECT (SELECT MIN(n.endpoint_id) FROM webhook_deliveries n WHERE n.state = 'pending' AND n.endpoint_id > owing.endpoint_id)
                   FROM owing WHERE owing.endpoint_id IS NOT NULL
               ),
               busy AS MATERIALIZED (
                 SELECT b.project_id, ${slow("e")} AS slow, COUNT(*) AS n
                   FROM webhook_deliveries b JOIN webhook_endpoints e ON e.id = b.endpoint_id
                  WHERE b.state = 'sending' GROUP BY 1, 2
               ),
               candidates AS (
                 SELECT d.id, w.project_id, COALESCE(w.last_claimed_at, w.created_at) AS last_claimed_at, ${slow("w")} AS slow,
                        COALESCE(q.n, 0) AS quick_busy, COALESCE(s.n, 0) AS slow_busy,
                        ROW_NUMBER() OVER (PARTITION BY w.id ORDER BY d.next_attempt_at, d.id)
                          + (SELECT COUNT(*) FROM webhook_deliveries b WHERE b.state = 'sending' AND b.endpoint_id = w.id) AS slot
                   FROM owing
                   JOIN webhook_endpoints w ON w.id = owing.endpoint_id AND w.enabled = 1
                   JOIN webhook_deliveries d ON d.id IN (
                     SELECT p.id FROM webhook_deliveries p
                      WHERE p.endpoint_id = w.id AND p.state = 'pending' AND p.next_attempt_at <= ?2
                        AND p.next_attempt_at > COALESCE(w.ended_before, -1) AND p.created_at > COALESCE(w.ended_before, -1)
                      ORDER BY p.next_attempt_at, p.id LIMIT ${MAX_IN_FLIGHT_PER_ENDPOINT})
                   LEFT JOIN busy q ON q.project_id = w.project_id AND q.slow = 0
                   LEFT JOIN busy s ON s.project_id = w.project_id AND s.slow = 1
                  WHERE EXISTS (SELECT 1 FROM projects p WHERE p.id = w.project_id)
               ),
               placed AS (
                 SELECT c.*,
                        ROW_NUMBER() OVER (PARTITION BY c.project_id, c.slow ORDER BY c.slot, c.last_claimed_at, c.id)
                          + CASE WHEN c.slow THEN c.slow_busy ELSE c.quick_busy END AS place
                   FROM candidates c WHERE c.slot <= ${MAX_IN_FLIGHT_PER_ENDPOINT}
               ),
               turned AS (
                 SELECT p.*,
                        ROW_NUMBER() OVER (PARTITION BY p.project_id ORDER BY p.place, p.last_claimed_at, p.id)
                          + p.quick_busy + p.slow_busy AS turn
                   FROM placed p WHERE NOT p.slow OR p.place <= ${MAX_SLOW_IN_FLIGHT_PER_PROJECT}
               ),
               ranked AS (
                 SELECT t.*, ROW_NUMBER() OVER (PARTITION BY t.slow ORDER BY t.place, t.last_claimed_at, t.id) AS lane
                   FROM turned t WHERE t.turn <= ${MAX_IN_FLIGHT_PER_PROJECT}
               )
               SELECT id FROM ranked WHERE NOT slow OR lane <= ?5 ORDER BY place, last_claimed_at, id LIMIT ?4)
            RETURNING id, endpoint_id, project_id, event_id, event_type, kind, attempts, created_at,
              (SELECT ${slow("w")} FROM webhook_endpoints w WHERE w.id = endpoint_id) AS slow`,
      args: [leaseToken, now, now + DELIVERY_LEASE_MS, limit, slowLimit],
    },
    {
      sql: `UPDATE webhook_endpoints SET last_claimed_at = ?2
             WHERE id IN (SELECT endpoint_id FROM webhook_deliveries WHERE state = 'sending' AND lease_token = ?1)`,
      args: [leaseToken, now],
    },
  ];
}

const DELAY_AFTER_ATTEMPT = `CASE attempts ${RETRY_DELAYS_MS.map((ms, i) => `WHEN ${i + 1} THEN ${ms}`).join(" ")} ELSE 0 END`;

/** Whether a delivery may still be sent: its endpoint is there and enabled, and was not disabled since the delivery was made. */
export const stillWanted = (delivery = "webhook_deliveries") =>
  `EXISTS (SELECT 1 FROM webhook_endpoints w
            WHERE w.id = ${delivery}.endpoint_id AND w.enabled = 1 AND ${delivery}.created_at > COALESCE(w.ended_before, -1))`;

/** The attempt was counted when it was claimed. Nobody knows whether the receiver got it. */
export function releaseExpiredStatement(now: number): SqlStatement {
  const over = `attempts >= ${MAX_ATTEMPTS}`;
  return {
    sql: `UPDATE webhook_deliveries
             SET state = CASE WHEN ${over} OR NOT ${stillWanted()} THEN 'dead' ELSE 'pending' END,
                 error = CASE WHEN ${stillWanted()} THEN 'lease_expired' ELSE 'endpoint_disabled' END,
                 next_attempt_at = ?1 + ${DELAY_AFTER_ATTEMPT},
                 http_status = NULL, duration_ms = NULL, lease_token = NULL, lease_until = NULL, updated_at = ?1
           WHERE state = 'sending' AND lease_until <= ?1
          RETURNING state, next_attempt_at`,
    args: [now],
  };
}
