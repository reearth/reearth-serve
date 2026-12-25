/**
 * Fixed-window limits for requests that start expensive work. The window of a
 * key opens at its first request. Not for hot paths: every take is a database
 * write.
 */
export interface LimitRule {
  key: string;
  /** Requests allowed in one window. */
  limit: number;
  /** At most `MAX_WINDOW_MS`, or the purge would reopen a window early. */
  windowMs: number;
}

/** Proof of one counted request, needed to give it back. */
export interface LimitGrant {
  key: string;
  windowStart: number;
}

export type LimitResult =
  | { ok: true; grant: LimitGrant }
  | { ok: false; retryAfterSeconds: number };

export interface RequestLimits {
  take(rule: LimitRule, now: number): Promise<LimitResult>;
  /** Uncounts a request whose work never started. A no-op once its window has closed. */
  refund(grant: LimitGrant): Promise<void>;
  /** Removes rows whose window opened before `before`. */
  purge(before: number): Promise<number>;
}

export const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
