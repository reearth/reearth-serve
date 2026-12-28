import { setTimeout as sleep } from "node:timers/promises";
import { matchesFilter, type EventFilter, type EventPayload } from "../core/event/model";
import { LATEST_CURSOR, type EventListResponse } from "../shared/events";
import { errorText } from "./helpers";
import type { EventItem } from "./event";
import type { Forwarded } from "./webhook-forward";

const POLL_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;

export type ListenDeps = {
  page(cursor: string): Promise<EventListResponse>;
  forward(payload: EventPayload): Promise<Forwarded>;
  report(event: EventItem, forwarded: Forwarded): void;
  warn(message: string): void;
  signal: AbortSignal;
  pollMs?: number;
};

/** Follows the log from now on and forwards each matching event once, in order, until the signal is aborted. */
export async function listen(filters: EventFilter[], { page, forward, report, warn, signal, pollMs = POLL_MS }: ListenDeps): Promise<void> {
  let cursor = LATEST_CURSOR;
  let failures = 0;
  while (!signal.aborted) {
    let next: EventListResponse;
    try {
      next = await page(cursor);
      failures = 0;
    } catch (e) {
      if (isRefusal(e)) throw e;
      failures++;
      warn(`Reading events failed, trying again: ${errorText(e)}`);
      await pause(Math.min(pollMs * 2 ** failures, MAX_BACKOFF_MS), signal);
      continue;
    }
    for (const event of next.events) {
      if (signal.aborted) return;
      if (filters.some((filter) => matchesFilter(filter, event.type))) report(event, await forward(asSent(event)));
    }
    if (next.cursor) cursor = next.cursor;
    if (next.events.length === 0) await pause(pollMs, signal);
  }
}

/** The query API adds the user behind an actor ID. A webhook never carries it. */
function asSent({ actor: { type, id }, ...event }: EventItem): EventPayload {
  return { ...event, actor: { type, id } } as EventPayload;
}

/** `apiGet` throws `<status>: <body>`. A 4xx other than 429 stays wrong however often it is asked. */
const isRefusal = (e: unknown) => e instanceof Error && /^4(?!29)\d\d: /.test(e.message);

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await sleep(ms, undefined, { signal }).catch(() => {});
}
