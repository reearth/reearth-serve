import type { EventLog } from "../core/event/log";
import type { EventRetention } from "../core/event/settings";
import type { SqlClient } from "../core/sql/port";
import { SqlEventErasure } from "./sql/event-erasure";
import { SqlEventRetention } from "./sql/event-retention";
import { SqlEventStore } from "./sql/event-store";
import { EventRecorder } from "./sql/events";
import { SqlWebhookStore } from "./sql/webhooks";

export function buildEventLog(sql: SqlClient, retention: EventRetention, erasureSecret: string | null): EventLog {
  return {
    store: new SqlEventStore(sql), erasure: new SqlEventErasure(sql), expiry: new SqlEventRetention(sql),
    deliveries: new SqlWebhookStore(sql, EventRecorder.off(sql)), retention, erasureSecret,
  };
}
