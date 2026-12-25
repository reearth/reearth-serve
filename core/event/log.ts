import type { WebhookUpkeepStore } from "../webhook/housekeeping";
import type { ErasureStore } from "./erasure";
import type { EventStore } from "./repository";
import type { EventExpiryStore } from "./retention";
import type { EventRetention } from "./settings";

/** The event log as a deployment holds it: read, erased from and expired. Writing it is part of each write (`recording.ts`). */
export type EventLog = {
  store: EventStore;
  erasure: ErasureStore;
  /** What an erasure request must carry. Null: no request is let in. */
  erasureSecret: string | null;
  expiry: EventExpiryStore;
  /** Deliveries hold events, also those left from before webhooks were switched off. */
  deliveries: WebhookUpkeepStore;
  retention: EventRetention;
};
