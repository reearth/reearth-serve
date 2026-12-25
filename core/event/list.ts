import type { EventListResponse } from "../../shared/events";
import { encodeEventCursor } from "./cursor";
import { eventPayload, type EventRecord } from "./model";
import type { EventQuery, EventStore } from "./repository";

/** One page of the log, newest first. */
async function readBack(store: EventStore, query: EventQuery): Promise<{ page: EventRecord[]; cursor?: string }> {
  const rows = await store.list({ ...query, limit: query.limit + 1 });
  const page = rows.slice(0, query.limit);
  return rows.length > query.limit ? { page, cursor: encodeEventCursor("desc", page[page.length - 1].seq) } : { page };
}

/** The cursor is from before a restore, so what was written since may lie on its near side. */
export class CursorAheadOfLog extends Error {}

/** One page of what came after `fromSeq`, with a cursor to go on from even when there is nothing yet. */
async function follow(store: EventStore, query: EventQuery): Promise<{ page: EventRecord[]; cursor: string }> {
  // Read before the page: the page then holds every match up to here, so a page
  // that is not full may move the cursor past the rows that did not match.
  const end = await store.latestSeq(query.projectId);
  const page = await store.list(query);
  if (page.length === 0 && query.fromSeq !== undefined && query.fromSeq > end && query.fromSeq > await store.lastSeq()) throw new CursorAheadOfLog();
  const last = page[page.length - 1]?.seq ?? 0;
  const reached = page.length < query.limit ? Math.max(end, last) : last;
  return { page, cursor: encodeEventCursor("asc", Math.max(reached, query.fromSeq ?? 0)) };
}

export async function listEvents(store: EventStore, query: EventQuery): Promise<EventListResponse> {
  const { page, cursor } = query.order === "asc" ? await follow(store, query) : await readBack(store, query);
  const actorIds = page.flatMap((event) => (event.actor.type === "user" && event.actor.id ? [event.actor.id] : []));
  const users = await store.usersOf(query.projectId, [...new Set(actorIds)]);
  const events = page.map((event) => {
    const payload = eventPayload(event);
    const userId = event.actor.type === "user" && event.actor.id ? users.get(event.actor.id) : undefined;
    return userId === undefined ? payload : { ...payload, actor: { ...payload.actor, userId } };
  });
  return cursor === undefined ? { events } : { events, cursor };
}

/** An empty page whose cursor points past everything written so far. */
export async function followFromNow(store: EventStore, projectId: string): Promise<EventListResponse> {
  return { events: [], cursor: encodeEventCursor("asc", await store.latestSeq(projectId)) };
}
