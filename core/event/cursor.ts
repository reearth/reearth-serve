import type { EventQuery } from "./repository";

type Order = EventQuery["order"];

/**
 * A cursor names a place in the log and the direction it was read in. It names
 * no project: every query filters by the project of the route, so a cursor
 * taken from another project reaches nothing in that one.
 */
export function encodeEventCursor(order: Order, seq: number): string {
  return btoa(`${order}:${seq}`).replaceAll("=", "");
}

/** Null for anything `encodeEventCursor` would not have answered for this order. */
export function decodeEventCursor(cursor: string, order: Order): number | null {
  let text: string;
  try {
    text = atob(cursor);
  } catch {
    return null;
  }
  const match = /^(asc|desc):(0|[1-9]\d{0,15})$/.exec(text);
  if (!match || match[1] !== order) return null;
  const seq = Number(match[2]);
  return Number.isSafeInteger(seq) && encodeEventCursor(order, seq) === cursor ? seq : null;
}
