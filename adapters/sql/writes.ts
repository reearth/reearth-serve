import { AssetGone, HoldLost, NotCurrent, ProjectGone, type AtomicWrites, type OriginalSource, type Published } from "../../core/asset/repository";
import { MAX_UPLOAD_EXPIRY_SECONDS } from "../../core/asset/usecase/create-upload-session";
import type { CompatPublish } from "../../core/compat/repository";
import type { SqlClient, SqlResult, SqlStatement } from "../../core/sql/port";
import {
  ASSET_INSERT_SQL, assetCreateArgs,
  ASSET_EXTRACTION_UPDATE_SQL, assetExtractionUpdateArgs,
  JOB_UPSERT_SQL, jobUpsertArgs,
  VERSION_INSERT_SQL, versionInsertArgs, assignedVersion,
  VERSION_EXTRACTION_UPDATE_SQL, versionExtractionUpdateArgs,
  USAGE_INCREMENT_SQL, usageIncrementArgs,
  USAGE_DECREMENT_FOR_ASSET_SQL,
  CLEANUP_PENDING_ADD_SQL,
} from "./stores";
import { parseSiteHost, SITE_HOSTS_RELEASE_BY_ASSET_SQL } from "./site-hosts";
import { compatDeleteByAsset, compatHolds, compatPublish, replacing } from "./compat";
import {
  blobAdoptStatements, blobReleaseForAssetStatements, blobReleaseForVersionStatements, classicRetireForVersionsStatement, classicRetireStatement, originalStatements,
  type SqlGuard,
} from "./blob-refs";
import { classicRetirement, originalKey } from "../../core/blob/model";
import { EventRecorder, type EventDraft } from "./events";
import {
  activeVersionChanged, assetCreated, assetDeleted, assetStatusChanged, siteHostsReleasedWithAsset, versionCreated,
  versionDeleted, versionStatusChanged,
} from "./event-drafts";

// Fails the batch (`filename` is NOT NULL) for an asset that has not expired.
const REQUIRE_EXPIRED_SQL =
  "UPDATE assets SET filename = NULL WHERE id = ?1 AND NOT (expires_at > 0 AND expires_at < ?2)";

// The version's bytes, guarded like the asset's: once the row is gone a
// repeated delete changes nothing. A version never counted as an asset.
const USAGE_DECREMENT_FOR_VERSION_SQL =
  `UPDATE storage_usage
     SET total_size = MAX(0, total_size - ?2), updated_at = ?4
     WHERE scope = ?1 AND EXISTS (SELECT 1 FROM asset_versions WHERE id = ?3)`;

/**
 * `AtomicWrites` over the SQL port: every composite write is one `batch()`,
 * which is atomic on D1 and one round trip on a Hrana server (ADR-012 §3).
 *
 * The statements are exactly the ones the individual stores issue — the SQL
 * lives in `stores.ts` and is shared, so the two paths cannot drift.
 */
export class SqlAtomicWrites implements AtomicWrites {
  constructor(db: SqlClient, private events = EventRecorder.off(db)) {}

  async createAsset({ asset, job, verificationJob, usageScopes, publish, original }: Parameters<AtomicWrites["createAsset"]>[0]): Promise<Published> {
    const statements: SqlStatement[] = [];
    // The job row first: the asset's `jobId` points at it.
    if (job) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) });
    if (verificationJob) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(verificationJob) });
    const assetIndex = statements.length;
    statements.push({ sql: ASSET_INSERT_SQL, args: assetCreateArgs(asset) });
    statements.push(...usageStatements(usageScopes, asset.size, 1));
    // A publish holds an upload session, which is deleted with its project.
    const parent = asset.projectId ? rowExists("projects", asset.projectId) : undefined;
    const { results, generation } = await this.batchPublishing(statements, assetCreated(asset.id, asset.contentType), { publish, original, parent });
    if (results[assetIndex].rowsAffected === 0) throw new ProjectGone();
    return { generation };
  }

  async createVersion({ version, job, verificationJob, usageScopes, publish, original, replaces }: Parameters<AtomicWrites["createVersion"]>[0]) {
    const statements: SqlStatement[] = [];
    if (job) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) });
    if (verificationJob) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(verificationJob) });
    const versionIndex = statements.length;
    statements.push({ sql: VERSION_INSERT_SQL, args: versionInsertArgs(version) });
    statements.push(...usageStatements(usageScopes, version.size, 0));
    // A publish holds a lease on the asset's binding, which is deleted with the asset.
    const parent = replaces === undefined ? rowExists("assets", version.assetId) : replacing(version.assetId, replaces, version.id);
    const { results, generation } = await this.batchPublishing(
      statements, versionCreated(version.id, version.contentType), { publish, original, parent, last: replaces === undefined ? [] : activeVersionCleared(version) },
    );
    if (results[versionIndex].rows.length === 0) throw replaces === undefined ? new AssetGone() : new NotCurrent();
    return { ...version, version: assignedVersion(results[versionIndex].rows), generation };
  }

  /**
   * `rows` and the claims on their bytes, all under one condition: the hold of
   * `publish`, or that the row's `parent` exists. When it does not hold, no
   * statement does anything, so a count never moves without its row.
   */
  private async batchPublishing(
    rows: SqlStatement[], event: EventDraft,
    { publish, original, parent, last = [] }: { publish?: CompatPublish; original?: OriginalSource; parent?: SqlGuard; last?: (SqlStatement | EventDraft)[] },
  ): Promise<{ results: SqlResult[] } & Published> {
    const condition = publish ? (first: number) => compatHolds(publish, first) : parent;
    const claims = original ? originalStatements(original, Date.now(), condition) : [];
    const statements = [...(condition ? rows.map((s) => guarded(s, condition)) : rows), ...claims];
    if (!publish) return { results: await this.events.batch([...statements, event, ...last]), generation: null };
    const published = compatPublish(publish);
    const activeVersion = publish.hold.kind === "lease" ? [heldActiveVersionCleared(publish)] : [];
    // Ahead of the statements that move the session on, while the hold the rows were written under can still be seen.
    const results = await this.events.batch([...activeVersion, ...statements, whileHeld(event, publish), ...published.statements]);
    const issued = results[statements.length + published.generationAt].rows[0]?.last_generation;
    if (issued === undefined) throw new HoldLost();
    return { results, generation: Number(issued) };
  }

  async deleteAsset({ asset, usageScopes, cleanupPrefix, releasedAt, ifExpiredAt }: Parameters<AtomicWrites["deleteAsset"]>[0]) {
    const now = Date.now();
    const statements: SqlStatement[] = ifExpiredAt === undefined ? [] : [{ sql: REQUIRE_EXPIRED_SQL, args: [asset.id, ifExpiredAt] }];
    statements.push(...(usageScopes ?? []).map((scope) => ({
      sql: USAGE_DECREMENT_FOR_ASSET_SQL,
      args: [scope, asset.size, asset.id, now],
    })));
    // Released while the rows that hold the bytes still exist.
    statements.push(
      ...blobReleaseForAssetStatements(asset.id, now),
      classicRetireStatement("assets", asset.id, classicRetirement(asset, now), now),
      classicRetireForVersionsStatement(asset.id, MAX_UPLOAD_EXPIRY_SECONDS * 1000, now),
    );
    const releaseIndex = statements.length;
    statements.push(
      { sql: SITE_HOSTS_RELEASE_BY_ASSET_SQL, args: [asset.id, releasedAt ?? now] },
      ...compatDeleteByAsset(asset.id),
      { sql: "DELETE FROM asset_versions WHERE asset_id = ?1", args: [asset.id] },
      { sql: "DELETE FROM assets WHERE id = ?1", args: [asset.id] },
    );
    if (cleanupPrefix) statements.push({ sql: CLEANUP_PENDING_ADD_SQL, args: [cleanupPrefix, now] });
    const results = await this.events.batch([siteHostsReleasedWithAsset(asset.id), assetDeleted(asset.id), ...statements]);
    return { releasedSiteHosts: results[releaseIndex].rows.map(parseSiteHost) };
  }

  async deleteVersion({ version, usageScopes, cleanupPrefix }: Parameters<AtomicWrites["deleteVersion"]>[0]): Promise<boolean> {
    const now = Date.now();
    const statements: SqlStatement[] = [
      ...(usageScopes ?? []).map((scope) => ({
        sql: USAGE_DECREMENT_FOR_VERSION_SQL,
        args: [scope, version.size, version.id, now],
      })),
      ...blobReleaseForVersionStatements(version.id, now),
      classicRetireStatement("asset_versions", version.id, {
        key: originalKey({ ...version, blobKey: null }),
        // A session's URL can still write the key until it expires.
        since: Math.max(now, version.createdAt + MAX_UPLOAD_EXPIRY_SECONDS * 1000),
      }, now),
      ...(cleanupPrefix ? [{ sql: CLEANUP_PENDING_ADD_SQL, args: [cleanupPrefix, now] }] : []),
      { sql: "DELETE FROM asset_versions WHERE id = ?1", args: [version.id] },
    ];
    const results = await this.events.batch([versionDeleted(version.id), ...statements]);
    return results[results.length - 1].rowsAffected > 0;
  }

  async saveJob({ job, asset, version }: Parameters<AtomicWrites["saveJob"]>[0]): Promise<void> {
    const steps: (SqlStatement | EventDraft)[] = [{ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) }];
    if (asset) {
      steps.push(assetStatusChanged(asset.id, asset.status ?? null));
      steps.push({ sql: ASSET_EXTRACTION_UPDATE_SQL, args: assetExtractionUpdateArgs(asset) });
    }
    if (version) {
      steps.push(versionStatusChanged(version.id, version.status ?? null));
      steps.push({ sql: VERSION_EXTRACTION_UPDATE_SQL, args: versionExtractionUpdateArgs(version) });
    }
    await this.events.batch(steps);
  }

  async saveVerified({ job, assetId, versionId, sha256, adopt }: Parameters<AtomicWrites["saveVerified"]>[0]): Promise<void> {
    if (versionId) {
      await this.events.batch([
        { sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) },
        {
          sql: "UPDATE asset_versions SET sha256 = ?3, integrity = 'verified' WHERE id = ?1 AND asset_id = ?2 AND integrity = 'pending'",
          args: [versionId, assetId, sha256],
        },
      ]);
      return;
    }
    await this.events.batch([
      { sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) },
      { sql: "UPDATE assets SET sha256 = ?2, integrity = 'verified' WHERE id = ?1 AND integrity = 'pending'", args: [assetId, sha256] },
      // After the update, so the guard sees the hash this write records.
      ...(adopt ? blobAdoptStatements(assetId, adopt, Date.now()) : []),
    ]);
  }
}

/** `compatPublish` clears the active version of an asset it holds, so that the new version is served. */
function heldActiveVersionCleared(publish: CompatPublish): EventDraft {
  return whileHeld(activeVersionChanged(publish.hold.assetId, null), publish);
}

/** So a publish that lost its hold, and is answered with an error, leaves no event. */
function whileHeld(event: EventDraft, publish: CompatPublish): EventDraft {
  return onlyIf(event, (first) => compatHolds(publish, first));
}

function onlyIf(event: EventDraft, condition: SqlGuard): EventDraft {
  const { sql, args } = condition(event.args.length + 1);
  return { ...event, from: `${event.from} AND ${sql}`, args: [...event.args, ...args] };
}

/** An overwrite that names what it replaces is served as soon as it is stored. Does nothing without the version's row. */
function activeVersionCleared({ id, assetId }: { id: string; assetId: string }): (SqlStatement | EventDraft)[] {
  return [
    onlyIf(activeVersionChanged(assetId, null), rowExists("asset_versions", id)),
    {
      sql: "UPDATE assets SET active_version_id = NULL WHERE id = ?1 AND EXISTS (SELECT 1 FROM asset_versions WHERE id = ?2)",
      args: [assetId, id],
    },
  ];
}

function rowExists(table: "projects" | "assets" | "asset_versions", id: string): SqlGuard {
  return (first) => ({ sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ?${first})`, args: [id] });
}

function guarded({ sql, args = [] }: SqlStatement, condition: SqlGuard): SqlStatement {
  const open = sql.indexOf("VALUES (");
  if (open < 0) throw new Error(`cannot guard a statement without VALUES: ${sql}`);
  let close = open + "VALUES ".length;
  for (let depth = 0; ; close++) {
    if (sql[close] === "(") depth++;
    else if (sql[close] === ")" && --depth === 0) break;
  }
  const holds = condition(args.length + 1);
  return {
    sql: `${sql.slice(0, open)}SELECT ${sql.slice(open + "VALUES (".length, close)} WHERE ${holds.sql}${sql.slice(close + 1)}`,
    args: [...args, ...holds.args],
  };
}

function usageStatements(scopes: string[] | undefined, sizeBytes: number, assetCount: number): SqlStatement[] {
  const now = Date.now();
  return (scopes ?? []).map((scope) => ({
    sql: USAGE_INCREMENT_SQL,
    args: usageIncrementArgs(scope, sizeBytes, assetCount, now),
  }));
}
