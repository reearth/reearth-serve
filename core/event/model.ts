/**
 * What the event log records (ADR-007 §1 and §3).
 *
 * An event holds IDs, numbers, types and statuses. It never holds a name, a
 * filename, an email address, an IP address, a hostname or a value a caller
 * typed: the log outlives what it describes, and part of it cannot be edited.
 */

import type { AuthUser } from "../auth/types";

export const EVENT_SCHEMA_VERSION = 1;

type AssetRef = { assetId: string };
type VersionRef = AssetRef & { versionId: string };
type SiteHostRef = { assetId: string | null; kind: "subdomain" | "custom" };
type EndpointRef = { endpointId: string };

/** Field names, never values. */
export type AssetField = "description" | "expiresAt" | "spa" | "userMeta";
export type VersionField = "userMeta";
export type EndpointField = "url" | "events" | "description" | "enabled" | "secret";

export type EventData = {
  "asset.created": AssetRef & { size: number; contentType: string | null; status: string | null };
  "asset.updated": AssetRef & { fields: AssetField[] };
  "asset.deleted": AssetRef;
  "asset.status_changed": AssetRef & { from: string | null; to: string | null };
  "asset.access_changed": AssetRef & { from: string; to: string };
  "asset.active_version_changed": AssetRef & { from: string | null; to: string | null };
  "asset.version.created": VersionRef & { version: number; size: number; contentType: string | null; status: string | null };
  "asset.version.updated": VersionRef & { version: number; fields: VersionField[] };
  "asset.version.status_changed": VersionRef & { version: number; from: string | null; to: string | null };
  "asset.version.deleted": VersionRef & { version: number };
  "site_host.claimed": SiteHostRef;
  "site_host.verified": SiteHostRef;
  "site_host.disabled": SiteHostRef;
  "site_host.enabled": SiteHostRef;
  "site_host.previews_changed": SiteHostRef & { previews: boolean };
  "site_host.released": SiteHostRef;
  "webhook.created": EndpointRef;
  "webhook.updated": EndpointRef & { fields: EndpointField[] };
  "webhook.disabled": EndpointRef & { reason: "failures" | "gone" };
  "webhook.deleted": EndpointRef;
};

export type EventType = keyof EventData;

const EVENT_TYPE_SET: Record<EventType, true> = {
  "asset.created": true,
  "asset.updated": true,
  "asset.deleted": true,
  "asset.status_changed": true,
  "asset.access_changed": true,
  "asset.active_version_changed": true,
  "asset.version.created": true,
  "asset.version.updated": true,
  "asset.version.status_changed": true,
  "asset.version.deleted": true,
  "site_host.claimed": true,
  "site_host.verified": true,
  "site_host.disabled": true,
  "site_host.enabled": true,
  "site_host.previews_changed": true,
  "site_host.released": true,
  "webhook.created": true,
  "webhook.updated": true,
  "webhook.disabled": true,
  "webhook.deleted": true,
};

export const EVENT_TYPES = Object.keys(EVENT_TYPE_SET) as EventType[];

export function isEventType(value: string): value is EventType {
  return Object.hasOwn(EVENT_TYPE_SET, value);
}

/**
 * Who caused a write, as the write path knows it. A `user` ID never reaches an
 * event: the log stores the random actor ID `event_actors` maps it to.
 */
export type Actor =
  | { type: "user"; userId: string }
  | { type: "service"; id: string }
  | { type: "system" };

/** A program's ID is prefixed, because a compatibility credential is a `service` actor too. */
export function actorOf(user: AuthUser): Actor {
  return user.clientId ? { type: "service", id: `client:${user.clientId}` } : { type: "user", userId: user.id };
}

export const SYSTEM_ACTOR: Actor = { type: "system" };

/** The actor as an event stores and sends it. `id` is null for the system. */
export type EventActor = { type: Actor["type"]; id: string | null };

export type EventRecord<T extends EventType = EventType> = {
  /** Commit order within this deployment. Internal: the API exposes it only inside a cursor. */
  seq: number;
  id: string;
  type: T;
  schemaVersion: number;
  projectId: string;
  /** Unix milliseconds. */
  timestamp: number;
  actor: EventActor;
  data: EventData[T];
};

/** `asset.version.created`, or a prefix ending in `.*`, or `*` for everything. */
export type EventFilter = string;

export const EVENT_RENAMES: ReadonlyMap<string, EventType> = new Map([
  ["asset.access.changed", "asset.access_changed"],
  ["asset.active_version.changed", "asset.active_version_changed"],
]);

export const STORED_EVENT_TYPES = [...EVENT_TYPES, ...EVENT_RENAMES.keys()];

export function currentEventName(name: string): string {
  return EVENT_RENAMES.get(name) ?? name;
}

function matchesName(filter: EventFilter, name: string): boolean {
  return filter.endsWith(".*") ? name.startsWith(filter.slice(0, -1)) : filter === name;
}

export function isEventFilter(value: string): boolean {
  return value === "*" || STORED_EVENT_TYPES.some((name) => matchesName(value, name));
}

export function matchesFilter(filter: EventFilter, type: string): boolean {
  if (filter === "*" || matchesName(filter, type)) return true;
  for (const [old, current] of EVENT_RENAMES) {
    if (type === current) return matchesName(filter, old);
    if (type === old) return matchesName(filter, current);
  }
  return false;
}

export function newActorId(): string {
  return `act_${crypto.randomUUID().replaceAll("-", "")}`;
}

/** The JSON a query answers and a webhook sends. `timestamp` is ISO 8601, as Standard Webhooks asks. */
export type EventPayload = {
  id: string;
  type: EventType;
  schemaVersion: number;
  timestamp: string;
  projectId: string;
  actor: EventActor;
  data: EventData[EventType];
  /** Present and true only on a delivery made by the test route. */
  test?: true;
};

export function eventPayload(event: Omit<EventRecord, "seq">): EventPayload {
  return {
    id: event.id,
    type: event.type,
    schemaVersion: event.schemaVersion,
    timestamp: new Date(event.timestamp).toISOString(),
    projectId: event.projectId,
    actor: event.actor,
    data: event.data,
  };
}

const SAMPLE_ASSET = { assetId: "0000000000000000" };
const SAMPLE_VERSION = { ...SAMPLE_ASSET, versionId: "0000000000000001", version: 1 };
const SAMPLE_HOST = { ...SAMPLE_ASSET, kind: "subdomain" as const };
const SAMPLE_ENDPOINT = { endpointId: "wh_00000000000000000000000000000000" };

const SAMPLE_DATA: EventData = {
  "asset.created": { ...SAMPLE_ASSET, size: 1024, contentType: "application/zip", status: "pending" },
  "asset.updated": { ...SAMPLE_ASSET, fields: ["description"] },
  "asset.deleted": SAMPLE_ASSET,
  "asset.status_changed": { ...SAMPLE_ASSET, from: "extracting", to: "ready" },
  "asset.access_changed": { ...SAMPLE_ASSET, from: "public", to: "restricted" },
  "asset.active_version_changed": { ...SAMPLE_ASSET, from: null, to: SAMPLE_VERSION.versionId },
  "asset.version.created": { ...SAMPLE_VERSION, size: 1024, contentType: "application/zip", status: "pending" },
  "asset.version.updated": { ...SAMPLE_VERSION, fields: ["userMeta"] },
  "asset.version.status_changed": { ...SAMPLE_VERSION, from: "extracting", to: "ready" },
  "asset.version.deleted": SAMPLE_VERSION,
  "site_host.claimed": SAMPLE_HOST,
  "site_host.verified": { ...SAMPLE_HOST, kind: "custom" },
  "site_host.disabled": SAMPLE_HOST,
  "site_host.enabled": SAMPLE_HOST,
  "site_host.previews_changed": { ...SAMPLE_HOST, previews: true },
  "site_host.released": SAMPLE_HOST,
  "webhook.created": SAMPLE_ENDPOINT,
  "webhook.updated": { ...SAMPLE_ENDPOINT, fields: ["events"] },
  "webhook.disabled": { ...SAMPLE_ENDPOINT, reason: "failures" },
  "webhook.deleted": SAMPLE_ENDPOINT,
};

/** A made-up event of `type`, the same for the same input. Never written to the log. */
export function samplePayload(type: EventType, input: { id: string; projectId: string; timestamp: number }): EventPayload {
  return {
    ...eventPayload({
      ...input, type, schemaVersion: EVENT_SCHEMA_VERSION,
      actor: { type: "system", id: null }, data: SAMPLE_DATA[type],
    }),
    test: true,
  };
}
