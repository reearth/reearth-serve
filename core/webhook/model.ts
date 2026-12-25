import type { EventFilter, EventType } from "../event/model";

export type DisabledReason = "manual" | "failures" | "gone";

/** An endpoint as code outside the signer sees it. There is no field for the secret, so none can leak. */
export type WebhookEndpoint = {
  id: string;
  projectId: string;
  url: string;
  description: string | null;
  events: EventFilter[];
  enabled: boolean;
  disabledReason: DisabledReason | null;
  consecutiveFailures: number;
  failingSince: number | null;
  /** While set, deliveries are signed with the old secret as well. */
  previousSecretUntil: number | null;
  createdAt: number;
  updatedAt: number;
};

export type DeliveryKind = "event" | "replay" | "test";
export type DeliveryState = "pending" | "sending" | "succeeded" | "dead";

/**
 * Why an attempt failed, as a fixed word. The response body and the transport's
 * own error text are never kept: both can carry what an internal host said.
 */
export const DELIVERY_ERRORS = [
  "http_status", "redirect", "timeout", "dns", "refused_address", "refused_url",
  "connection", "tls", "lease_expired", "expired", "endpoint_disabled", "event_missing", "secret_unavailable", "project_limit",
] as const;
export type DeliveryError = (typeof DELIVERY_ERRORS)[number];

export type WebhookDelivery = {
  /** Also the `webhook-id` header: the same on every attempt, new for a replay. */
  id: string;
  endpointId: string;
  projectId: string;
  eventId: string;
  eventType: EventType;
  kind: DeliveryKind;
  /** 0 for the first delivery of an event to an endpoint, then 1, 2, ... */
  replay: number;
  state: DeliveryState;
  attempts: number;
  /** Meaningful only while `pending`. */
  nextAttemptAt: number;
  httpStatus: number | null;
  error: DeliveryError | null;
  durationMs: number | null;
  /** How many deliveries were never made, on a row with `project_limit` that stands for them. Else 0. */
  leftOut: number;
  createdAt: number;
  updatedAt: number;
};

export const MAX_ATTEMPTS = 5;
/** Delay before attempts 2 to 5. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;
/** Up to this share is added at random, so receivers that failed together are not retried together. */
export const RETRY_JITTER = 0.2;
export const MAX_RETRY_AFTER_MS = 6 * 60 * 60_000;
/** Covers address lookup, connection, headers and body together. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** Longer than address lookup, request and bookkeeping together, so a live sender never loses its row. */
export const DELIVERY_LEASE_MS = 60_000;
export const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const ENDPOINTS_PER_PROJECT = 20;
/**
 * Deliveries a project may be owed. Above it an event is recorded without its
 * deliveries, and one row for each endpoint and hour counts them.
 */
export const MAX_OPEN_DELIVERIES_PER_PROJECT = 10_000;
export const LEFT_OUT_PERIOD_MS = 60 * 60_000;
/** So an endpoint that never answers holds only a few of a sender's slots. */
export const MAX_IN_FLIGHT_PER_ENDPOINT = 2;
/** The same for a project, which may have `ENDPOINTS_PER_PROJECT` of them. Below the concurrency of every sender. */
export const MAX_IN_FLIGHT_PER_PROJECT = 4;
/** An attempt that takes this long makes its endpoint slow for `SLOW_FOR_MS`, whatever its later attempts take. */
export const SLOW_ATTEMPT_MS = 2_000;
export const SLOW_FOR_MS = 60 * 60_000;
/** Below `MAX_IN_FLIGHT_PER_PROJECT`, so slow endpoints leave room for the others of their project. */
export const MAX_SLOW_IN_FLIGHT_PER_PROJECT = 3;
/** The share of its slots a sender keeps free of slow endpoints. */
export const SLOTS_KEPT_FROM_SLOW = 0.25;
/** A delivery still owed after this long has failed. An event cannot be exported or expire while one is open. */
export const DELIVERY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** Deliveries one replay call may make. */
export const MAX_REPLAY = 100;
/** Test and replay deliveries a project may make in any minute. */
export const MANUAL_DELIVERIES_PER_MINUTE = 100;
/** How long the old secret still signs after a rotation. */
export const SECRET_ROTATION_MS = 24 * 60 * 60_000;
/** Disabled once both hold: this many failures in a row, over at least this long. */
export const DISABLE_AFTER_FAILURES = 50;
export const DISABLE_AFTER_MS = 24 * 60 * 60_000;
