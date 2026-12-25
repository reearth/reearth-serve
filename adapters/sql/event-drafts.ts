import type { AssetField, EndpointField, VersionField } from "../../core/event/model";
import type { SqlValue } from "../../core/sql/port";
import { EVENT_CONTENT_TYPES } from "./event-content-types";
import type { EventDraft } from "./events";

/** `type/subtype` alone, since parameters can hold a filename. Null for a type that is not in the list. */
export function eventContentType(contentType: string): string | null {
  const essence = contentType.split(";", 1)[0].trim().toLowerCase();
  return EVENT_CONTENT_TYPES.has(essence) ? essence : null;
}

const asset = { projectId: "a.project_id", assetId: "a.id" };
const FROM_ASSET = "FROM assets a WHERE a.id = ?1";
const FROM_VERSION = "FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?1";
const VERSION_REF = "'assetId', a.id, 'versionId', v.id, 'version', v.version";

/** After the insert. A create that runs twice for one asset is one event. */
export function assetCreated(id: string, contentType: string): EventDraft {
  return {
    ...asset, type: "asset.created",
    data: "json_object('assetId', a.id, 'size', a.size, 'contentType', ?2, 'status', a.status)",
    from: `${FROM_ASSET} AND NOT EXISTS (SELECT 1 FROM events x WHERE x.asset_id = a.id AND x.type = 'asset.created')`,
    args: [id, eventContentType(contentType)],
  };
}

/** What an update writes. `column` is where the value is now, and `as` makes the new one of the parameter `to` is bound to. */
type Change<F> = { field: F; column: string; to: SqlValue; as?: (param: string) => string };

/** The names of the fields whose value differs, and the condition that there is one. Binds from `?2`. */
function changed<F extends string>(changes: Change<F>[]): { fields: string; any: string; args: SqlValue[] } {
  const differs = changes.map(({ column, as }, i) => `${column} IS NOT ${as ? as(`?${i + 2}`) : `?${i + 2}`}`);
  const names = changes.map(({ field }, i) => `CASE WHEN ${differs[i]} THEN '${field}' END`);
  return {
    fields: `json((SELECT json_group_array(value) FROM json_each(json_array(${names.join(", ")})) WHERE value IS NOT NULL))`,
    any: `(${differs.join(" OR ")})`,
    args: changes.map(({ to }) => to),
  };
}

/** Before the update. */
export function assetUpdated(id: string, changes: Change<AssetField>[], guard = "1 = 1"): EventDraft {
  const { fields, any, args } = changed(changes);
  return {
    ...asset, type: "asset.updated",
    data: `json_object('assetId', a.id, 'fields', ${fields})`, from: `${FROM_ASSET} AND ${any} AND ${guard}`, args: [id, ...args],
  };
}

/** Before the delete. */
export function assetDeleted(id: string): EventDraft {
  return { ...asset, type: "asset.deleted", data: "json_object('assetId', a.id)", from: FROM_ASSET, args: [id] };
}

/** Before the update, which an asset whose version 0 was deleted does not take. */
export function assetStatusChanged(id: string, to: string | null): EventDraft {
  return {
    ...asset, type: "asset.status_changed",
    data: "json_object('assetId', a.id, 'from', a.status, 'to', ?2)", from: `${FROM_ASSET} AND a.status IS NOT ?2 AND a.original_deleted_at IS NULL`, args: [id, to],
  };
}

/** Before the update. A new password on a protected asset is a change too, with `from` equal to `to`. */
export function assetAccessChanged(id: string, to: "public" | "password" | "restricted", guard = "1 = 1"): EventDraft {
  return {
    ...asset, type: "asset.access.changed",
    data: "json_object('assetId', a.id, 'from', COALESCE(a.access, 'public'), 'to', ?2)",
    from: `${FROM_ASSET} AND (COALESCE(a.access, 'public') <> ?2 OR ?2 = 'password') AND ${guard}`, args: [id, to],
  };
}

/** Before the update. */
export function activeVersionChanged(id: string, to: string | null): EventDraft {
  return {
    ...asset, type: "asset.active_version.changed",
    data: "json_object('assetId', a.id, 'from', a.active_version_id, 'to', ?2)",
    from: `${FROM_ASSET} AND a.active_version_id IS NOT ?2`, args: [id, to],
  };
}

/** After the insert, which assigns the number. */
export function versionCreated(versionId: string, contentType: string): EventDraft {
  return {
    ...asset, type: "asset.version.created",
    data: `json_object(${VERSION_REF}, 'size', v.size, 'contentType', ?2, 'status', v.status)`,
    from: FROM_VERSION, args: [versionId, eventContentType(contentType)],
  };
}

/** Before the update. */
export function versionUpdated(versionId: string, changes: Change<VersionField>[]): EventDraft {
  const { fields, any, args } = changed(changes);
  return {
    ...asset, type: "asset.version.updated",
    data: `json_object(${VERSION_REF}, 'fields', ${fields})`, from: `${FROM_VERSION} AND ${any}`, args: [versionId, ...args],
  };
}

/** Before the update. */
export function versionStatusChanged(versionId: string, to: string | null): EventDraft {
  return {
    ...asset, type: "asset.version.status_changed",
    data: `json_object(${VERSION_REF}, 'from', v.status, 'to', ?2)`,
    from: `${FROM_VERSION} AND v.status IS NOT ?2`, args: [versionId, to],
  };
}

/** Before the delete. */
export function versionDeleted(versionId: string): EventDraft {
  return { ...asset, type: "asset.version.deleted", data: `json_object(${VERSION_REF})`, from: FROM_VERSION, args: [versionId] };
}

const host = { projectId: "h.project_id", assetId: "h.asset_id" };
const HOST_REF = "'assetId', h.asset_id, 'kind', h.kind";
const FROM_HOST = "FROM site_hosts h WHERE h.hostname = ?1 AND h.asset_id = ?2 AND h.released_at IS NULL";

/** Before the insert, under the insert's own two conditions: the asset exists and the name is free. */
export function siteHostClaimed(hostname: string, assetId: string, kind: "subdomain" | "custom"): EventDraft {
  return {
    ...asset, type: "site_host.claimed", data: "json_object('assetId', a.id, 'kind', ?3)",
    from: "FROM assets a WHERE a.id = ?2 AND NOT EXISTS (SELECT 1 FROM site_hosts WHERE hostname = ?1)",
    args: [hostname, assetId, kind],
  };
}

type HostChange = "site_host.verified" | "site_host.disabled" | "site_host.enabled" | "site_host.released";

/** The condition that makes each one a change, read before the update. */
const HOST_CHANGES: Record<HostChange, string> = {
  "site_host.verified": "h.verified_at IS NULL",
  "site_host.disabled": "h.disabled_at IS NULL",
  "site_host.enabled": "h.disabled_at IS NOT NULL",
  "site_host.released": "1 = 1",
};

export function siteHostChanged(type: HostChange, hostname: string, assetId: string): EventDraft {
  return { ...host, type, data: `json_object(${HOST_REF})`, from: `${FROM_HOST} AND ${HOST_CHANGES[type]}`, args: [hostname, assetId] };
}

/** Before the update. Setting previews again on a host from before version 0 adds the original to them, which is a change too. */
export function siteHostPreviewsChanged(hostname: string, assetId: string, previews: boolean): EventDraft {
  return {
    ...host, type: "site_host.previews_changed",
    data: `json_object(${HOST_REF}, 'previews', json(CASE ?3 WHEN 1 THEN 'true' ELSE 'false' END))`,
    from: `${FROM_HOST} AND (h.previews <> ?3 OR h.previews_original <> ?3)`, args: [hostname, assetId, previews ? 1 : 0],
  };
}

/** Before the delete, under the same conditions. Nothing for a name that was already released. */
export function siteHostTaken(
  seen: { hostname: string; assetId: string | null; projectId: string; createdAt: number; verifiedAt: number | null; releasedAt: number | null },
): EventDraft {
  return {
    ...host, type: "site_host.released", data: `json_object(${HOST_REF})`,
    from: `FROM site_hosts h WHERE h.hostname = ?1 AND h.asset_id IS ?2 AND h.project_id = ?3 AND h.created_at = ?4
             AND h.verified_at IS ?5 AND h.released_at IS ?6 AND h.released_at IS NULL`,
    args: [seen.hostname, seen.assetId, seen.projectId, seen.createdAt, seen.verifiedAt, seen.releasedAt],
  };
}

/** Before the release. One event for each name the asset still holds. */
export function siteHostsReleasedWithAsset(assetId: string): EventDraft {
  return {
    ...host, type: "site_host.released", data: `json_object(${HOST_REF})`,
    from: "FROM site_hosts h WHERE h.asset_id = ?1 AND h.released_at IS NULL", args: [assetId],
  };
}

const endpoint = { projectId: "w.project_id", assetId: "NULL" };

/** After the write, or before a delete. `guard` is a condition on `w` that makes it a change. */
export function webhookChanged(type: "webhook.created" | "webhook.deleted", id: string, guard = "1 = 1"): EventDraft {
  return {
    ...endpoint, type, data: "json_object('endpointId', w.id)", from: `FROM webhook_endpoints w WHERE w.id = ?1 AND ${guard}`, args: [id],
  };
}

export function webhookUpdated(id: string, fields: EndpointField[]): EventDraft {
  return {
    ...endpoint, type: "webhook.updated", data: "json_object('endpointId', w.id, 'fields', json(?2))",
    from: "FROM webhook_endpoints w WHERE w.id = ?1", args: [id, JSON.stringify(fields)],
  };
}

/** Before the update that disables it. `guard` is the same condition that update carries. */
export function webhookDisabled(id: string, reason: "failures" | "gone", guard = "1 = 1"): EventDraft {
  return {
    ...endpoint, type: "webhook.disabled", data: "json_object('endpointId', w.id, 'reason', ?2)",
    from: `FROM webhook_endpoints w WHERE w.id = ?1 AND w.enabled = 1 AND ${guard}`, args: [id, reason],
  };
}
