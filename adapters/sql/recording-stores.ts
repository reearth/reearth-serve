import type { Actor } from "../../core/event/model";
import type { RecordingStores } from "../../core/event/recording";
import type { StorageQuotas } from "../../core/usage/quota";
import type { SqlClient } from "../../core/sql/port";
import type { EventRecorder } from "./events";
import { SqlSiteHostStore } from "./site-hosts";
import { SqlMetadataStore, SqlVersionStore } from "./stores";
import { SqlAtomicWrites } from "./writes";

/** The stores whose writes leave events, for the system and, through `recordAs`, for another actor. `recorder` writes through the same `db`. */
export function recordingStores(
  db: SqlClient, recorder: EventRecorder, options: { assignOriginals?: boolean; quotas?: StorageQuotas } = {},
): RecordingStores & { recordAs(actor: Actor): RecordingStores } {
  const over = (events: EventRecorder): RecordingStores => ({
    metadata: new SqlMetadataStore(db, events),
    versions: new SqlVersionStore(db, events),
    writes: new SqlAtomicWrites(db, events, options),
    siteHosts: new SqlSiteHostStore(db, events),
  });
  return { ...over(recorder), recordAs: (actor) => over(recorder.as(actor)) };
}
