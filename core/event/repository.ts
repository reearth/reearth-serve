import type { EventFilter, EventRecord } from "./model";

export type EventQuery = {
  projectId: string;
  type?: EventFilter;
  assetId?: string;
  /** Unix milliseconds, inclusive. */
  after?: number;
  /** Unix milliseconds, exclusive. */
  before?: number;
  /** `desc` (newest first) for a reader, `asc` for a follower such as `webhook listen`. */
  order: "asc" | "desc";
  /** Exclusive: rows on the far side of this `seq` in the direction of `order`. */
  fromSeq?: number;
  limit: number;
};

/** Reads of the live event log. Writes happen inside the write they describe (`adapters/sql/events.ts`). */
export interface EventStore {
  list(query: EventQuery): Promise<EventRecord[]>;
  findMany(projectId: string, ids: readonly string[]): Promise<EventRecord[]>;
  /** The newest `seq` of a project, 0 when it has no events. Where a follower starts. */
  latestSeq(projectId: string): Promise<number>;
  /** The newest `seq` ever given to any event. A restored database counts from an earlier one again. */
  lastSeq(): Promise<number>;
  /** User IDs behind actor IDs, for a caller who may read the log. An erased or unknown ID is absent. */
  usersOf(projectId: string, actorIds: readonly string[]): Promise<Map<string, string>>;
}
