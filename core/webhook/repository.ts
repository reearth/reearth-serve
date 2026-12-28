import type { Page } from "../page";
import type { Actor, EndpointField, EventFilter, EventRecord, EventType } from "../event/model";
import type { DeliveryError, DeliveryKind, WebhookDelivery, WebhookEndpoint } from "./model";
import type { SealedSecret, SecretOwner } from "./secret";

export type NewEndpoint = {
  id: string;
  projectId: string;
  url: string;
  description: string | null;
  events: EventFilter[];
  secret: SealedSecret;
};

export type EndpointPatch = { url?: string; description?: string | null; events?: EventFilter[]; enabled?: boolean };

/** A delivery this sender holds until `DELIVERY_LEASE_MS` has passed. The attempt is already counted. */
export type ClaimedDelivery = {
  id: string;
  endpointId: string;
  projectId: string;
  eventId: string;
  eventType: EventType;
  kind: DeliveryKind;
  attempts: number;
  createdAt: number;
  /** Whether the endpoint was slow lately. */
  slow: boolean;
  leaseToken: string;
};

/** What is needed to send, read after the claim. `event` is null for a test, and when the event is gone. */
export type Outbound = {
  url: string;
  secret: SealedSecret;
  /** Set during the rotation window only. */
  previousSecret: SealedSecret | null;
  event: EventRecord | null;
};

export type Settlement =
  | { result: "succeeded"; httpStatus: number; durationMs: number }
  | {
    result: "failed";
    error: DeliveryError;
    httpStatus: number | null;
    durationMs: number | null;
    /** Null when no attempt is left. */
    retryAt: number | null;
    /** False when Serve itself was the reason. */
    countsAgainstEndpoint: boolean;
    /** The receiver answered that it is gone for good. No attempt follows if that turns the endpoint off. */
    gone: boolean;
  };

export type DeliveryQuery = Page & { status?: DeliveryStatus };
export type DeliveryStatus = "pending" | "succeeded" | "failed";

export type ManualRefusal = "disabled" | "rate_limited" | "not_found";
export type ReplaySelection = { eventIds: string[] } | { failedSince: number };

export type ListedDelivery = { deliveries: WebhookDelivery[]; cursor?: string };

export interface WebhookStore {
  create(endpoint: NewEndpoint, actor: Actor): Promise<"created" | "too_many" | "project_gone">;
  list(projectId: string): Promise<WebhookEndpoint[]>;
  find(projectId: string, id: string): Promise<WebhookEndpoint | null>;
  /** `fields` are the names that change. Nothing already owed is sent once it is disabled, also after it is enabled again; `endOwedToDisabled` ends the rows. */
  update(projectId: string, id: string, patch: EndpointPatch, fields: EndpointField[], actor: Actor): Promise<void>;
  /** The secret in use becomes the previous one until `previousUntil`. */
  rotateSecret(projectId: string, id: string, secret: SealedSecret, previousUntil: number, actor: Actor): Promise<void>;
  /** Nothing is sent from then on; `deleteOrphans` deletes its deliveries. False when there was nothing to delete. */
  delete(projectId: string, id: string, actor: Actor): Promise<boolean>;

  listDeliveries(projectId: string, endpointId: string, query: DeliveryQuery): Promise<ListedDelivery>;
  createTest(endpoint: SecretOwner, delivery: { eventId: string; eventType: EventType }): Promise<WebhookDelivery | ManualRefusal>;
  /** All of the selected events, or none. Event IDs of another project are left out. */
  replay(endpoint: SecretOwner, selection: ReplaySelection): Promise<WebhookDelivery[] | ManualRefusal>;

  /** Ends the hold of senders that never reported. Returns when each delivery that may be tried again is due. */
  releaseExpired(now: number): Promise<number[]>;
  /** At most `limit` deliveries, and at most `slowLimit` of them to slow endpoints. */
  claim(now: number, limit: number, slowLimit?: number): Promise<ClaimedDelivery[]>;
  /** Null when the endpoint is gone, or was disabled since the delivery was made. */
  outbound(delivery: ClaimedDelivery, now: number): Promise<Outbound | null>;
  /**
   * Does nothing when the sender no longer holds the delivery. The endpoint is
   * judged only while it still has `url`, the one the result came from.
   * `slow` says that the attempt took long, and marks the endpoint whatever its URL.
   */
  settle(delivery: ClaimedDelivery, url: string, settlement: Settlement, now: number, slow?: boolean): Promise<void>;

  /** Each changes, deletes or returns at most `limit` rows. */
  /** Ends deliveries made before `before` that are still owed and that no sender holds. */
  failOwedBefore(before: number, limit: number, now: number): Promise<number>;
  deleteFinishedBefore(before: number, limit: number): Promise<number>;
  /** Ends what is owed to endpoints that were disabled since. */
  endOwedToDisabled(limit: number, now: number): Promise<number>;
  /** Endpoints without a project, and deliveries without an endpoint. Returns the number of deliveries. */
  deleteOrphans(limit: number): Promise<number>;
  forgetPreviousSecrets(now: number): Promise<void>;
  listSealedWithOtherKeys(activePrefix: string, limit: number): Promise<(SecretOwner & { secret: SealedSecret; previousSecret: SealedSecret | null })[]>;
  /** Replaces the stored value only while it is still `from`. */
  reseal(endpointId: string, from: SealedSecret, to: SealedSecret): Promise<void>;
}
