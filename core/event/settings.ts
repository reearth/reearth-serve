const DAY_MS = 24 * 60 * 60_000;

/** A D1 restore reaches back 30 days. A shorter live window could lose the actor IDs of events already exported. */
export const MIN_LIVE_DAYS_ON_D1 = 30;
/** Longer than every webhook retry and any replay soon after a failure. */
export const MIN_LIVE_DAYS = 7;
/** Refuses a number of years typed where days are asked for. */
export const MIN_ARCHIVE_DAYS = 30;
const MAX_DAYS = 36_500;

export type EventRetention = { liveMs: number; archiveMs: number };

export type EventRetentionEnv = { EVENT_LIVE_DAYS?: string; EVENT_ARCHIVE_DAYS?: string };

/** Throws on a value it cannot take at its word, because a wrong one deletes the log early. */
export function parseEventRetention(env: EventRetentionEnv, minLiveDays: number = MIN_LIVE_DAYS): EventRetention {
  return {
    liveMs: days("EVENT_LIVE_DAYS", env.EVENT_LIVE_DAYS, 30, minLiveDays) * DAY_MS,
    archiveMs: days("EVENT_ARCHIVE_DAYS", env.EVENT_ARCHIVE_DAYS, 1825, MIN_ARCHIVE_DAYS) * DAY_MS,
  };
}

function days(name: string, value: string | undefined, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  const parsed = /^[1-9]\d{0,5}$/.test(value) ? Number(value) : NaN;
  if (!(parsed >= min && parsed <= MAX_DAYS)) {
    throw new Error(`${name} must be a whole number of days from ${min} to ${MAX_DAYS}`);
  }
  return parsed;
}
