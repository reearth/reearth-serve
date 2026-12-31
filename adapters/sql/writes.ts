import { AssetGone, AssetStillNeeded, HoldLost, NotCurrent, ProjectGone, type AtomicWrites, type OriginalSource, type Published } from "../../core/asset/repository";
import { SINGLE_UPLOAD_EXPIRY_SECONDS } from "../../core/asset/usecase/create-upload-session";
import type { AssetVersion } from "../../core/asset/model";
import { generateId } from "../../core/asset/usecase/shared";
import type { Job } from "../../core/job/model";
import type { CompatPublish } from "../../core/compat/repository";
import type { SqlClient, SqlResult, SqlStatement } from "../../core/sql/port";
import {
  ASSET_INSERT_SQL, assetCreateArgs,
  ASSET_EXPIRY_EXTEND_SQL, ASSET_EXTRACTION_UPDATE_SQL, assetExtractionUpdateArgs,
  JOB_UPSERT_SQL, jobUpsertArgs,
  VERSION_INSERT_SQL, versionInsertArgs, assignedVersion,
  VERSION_EXTRACTION_UPDATE_SQL, versionExtractionUpdateArgs,
  USAGE_INCREMENT_SQL, usageIncrementArgs,
  USAGE_DECREMENT_FOR_ASSET_SQL,
  CLEANUP_PENDING_ADD_SQL,
} from "./stores";
import { IN_EXTRACTION, type PendingPrefix } from "./cleanup";
import {
  assignOriginalStatement, deleteGuards, deleteOriginalSteps, deleteRefusal, originalsCreated, originalUserMetaEdited, ORIGINAL_GONE,
  raiseVersionMarkStatement,
} from "./original-versions";
import { parseSiteHost, SITE_HOSTS_RELEASE_BY_ASSET_SQL } from "./site-hosts";
import { queryFirst } from "./helpers";
import { batchWithinQuota, type CountedWrite } from "./usage";
import { NO_QUOTAS, type StorageQuotas } from "../../core/usage/quota";
import { compatDeleteByAsset, compatHolds, compatPublish, replacing } from "./compat";
import { insertNotice } from "./compat-upstream";
import {
  blobAdoptStatements, blobReleaseForAssetStatements, blobReleaseForVersionStatements, classicRetireForVersionsStatement, classicRetireStatement, originalStatements, reservedKey,
  type SqlGuard,
} from "./blob-refs";
import { classicRetirement, linkOver, originalKey } from "../../core/blob/model";
import { EventRecorder, type EventDraft } from "./events";
import {
  activeVersionChanged, assetCreated, assetDeleted, assetStatusChanged, assetUpdated, siteHostsReleasedWithAsset, versionCreated,
  versionDeleted, versionStatusChanged, versionUpdated,
} from "./event-drafts";

const STILL_NEEDED = `id = ?1 AND (NOT (expires_at > 0 AND expires_at < ?2) OR ${IN_EXTRACTION})`;
// Fails the batch (`filename` is NOT NULL) for an asset that is `STILL_NEEDED`.
const REQUIRE_EXPIRED_SQL = `UPDATE assets SET filename = NULL WHERE ${STILL_NEEDED}`;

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
  /** `assignOriginals`: a new asset's first upload gets its version 0 ID in the same write (ADR-005). */
  constructor(
    private db: SqlClient, private events = EventRecorder.off(db),
    private options: { assignOriginals?: boolean; quotas?: StorageQuotas } = {},
  ) {}

  async createAsset({ asset, job, verificationJob, usageScopes, publish, original }: Parameters<AtomicWrites["createAsset"]>[0]): Promise<Published> {
    const statements: SqlStatement[] = [];
    // The job row first: the asset's `jobId` points at it.
    if (job) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) });
    if (verificationJob) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(verificationJob) });
    const assetIndex = statements.length;
    statements.push({ sql: ASSET_INSERT_SQL, args: assetCreateArgs(asset) });
    statements.push(...usageStatements(usageScopes, asset.size, 1));
    const write = { table: "assets", id: asset.id, size: asset.size, scopes: usageScopes } as const;
    // A publish holds an upload session, which is deleted with its project.
    const parent = asset.projectId ? rowExists("projects", asset.projectId) : undefined;
    const events = [assetCreated(asset.id, asset.contentType)];
    const after: SqlStatement[] = [];
    if (this.options.assignOriginals) {
      const versionId = generateId();
      after.push(assignOriginalStatement(asset.id, versionId));
      events.push(originalsCreated([versionId]));
    }
    const { results, generation } = await this.batchPublishing(statements, write, events, { publish, original, parent, after });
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
    const write = { table: "asset_versions", id: version.id, size: version.size, scopes: usageScopes } as const;
    // A publish holds a lease on the asset's binding, which is deleted with the asset.
    const parent = replaces == null ? rowExists("assets", version.assetId) : replacing(version.assetId, replaces, version.id);
    const { results, generation } = await this.batchPublishing(
      statements, write, [versionCreated(version.id, version.contentType)],
      {
        publish, original, parent, after: [raiseVersionMarkStatement(version.assetId)],
        last: replaces === undefined ? [] : activeVersionCleared(version),
      },
    );
    if (results[versionIndex].rows.length === 0) throw replaces == null ? new AssetGone() : new NotCurrent();
    return { ...version, version: assignedVersion(results[versionIndex].rows), generation };
  }

  async editUserMeta({ target: { assetId, versionId }, edit, notice, now }: Parameters<AtomicWrites["editUserMeta"]>[0]) {
    const values = JSON.stringify(edit.values);
    const into = (column: string, param: string) => (edit.mode === "merge" ? `json_patch(COALESCE(${column}, '{}'), ${param})` : param);
    const change = (row: string) => {
      const column = `${row}.user_meta`;
      return [{ field: "userMeta" as const, column: `COALESCE(${column}, '{}')`, to: values, as: (param: string) => into(column, param) }];
    };
    // A notice is owed only for an edit that was made.
    const owed = (written: SqlGuard) => (notice ? [guarded(insertNotice(notice, now), written)] : []);
    const [edited] = await this.events.batch(versionId === null
      ? [
        assetUpdated(assetId, change("a"), "a.original_version_id IS NULL AND a.original_deleted_at IS NULL"),
        originalUserMetaEdited(assetId, values, into),
        {
          sql: `UPDATE assets
                   SET user_meta = CASE WHEN original_version_id IS NULL THEN ${into("user_meta", "?2")} ELSE user_meta END,
                       original_user_meta = CASE WHEN original_version_id IS NULL THEN NULL ELSE ${into("original_user_meta", "?2")} END
                 WHERE id = ?1 AND original_deleted_at IS NULL
             RETURNING CASE WHEN original_version_id IS NULL THEN user_meta ELSE original_user_meta END AS user_meta`,
          args: [assetId, values],
        },
        ...owed((first) => ({ sql: `EXISTS (SELECT 1 FROM assets WHERE id = ?${first} AND original_deleted_at IS NULL)`, args: [assetId] })),
      ]
      : [
        versionUpdated(versionId, change("v")),
        {
          sql: `UPDATE asset_versions SET user_meta = ${into("user_meta", "?2")} WHERE id = ?1 RETURNING user_meta`,
          args: [versionId, values],
        },
        ...owed(rowExists("asset_versions", versionId)),
      ]);
    const [row] = edited.rows;
    return row ? JSON.parse(row.user_meta as string) as Record<string, unknown> : null;
  }

  /**
   * `rows` and the claims on their bytes, all under one condition: the hold of
   * `publish`, or that the row's `parent` exists. When it does not hold, no
   * statement does anything, so a count never moves without its row. `after`
   * has no condition of its own and must do nothing without the row.
   */
  private async batchPublishing(
    rows: SqlStatement[], write: CountedWrite, events: EventDraft[],
    { publish, original, parent, after, last = [] }: { publish?: CompatPublish; original?: OriginalSource; parent?: SqlGuard; after: SqlStatement[]; last?: (SqlStatement | EventDraft)[] },
  ): Promise<{ results: SqlResult[] } & Published> {
    const run = (steps: (SqlStatement | EventDraft)[]) =>
      batchWithinQuota(this.db, (batch) => this.events.batch(batch), this.options.quotas ?? NO_QUOTAS, { ...write, upload: publish?.upload.id ?? (original && reservedKey(original)) }, steps);
    const condition = publish ? (first: number) => compatHolds(publish, first) : parent;
    const claims = original ? originalStatements(original, Date.now(), condition) : [];
    const statements = [...(condition ? rows.map((s) => guarded(s, condition)) : rows), ...claims, ...after];
    if (!publish) return { results: await run([...statements, ...events, ...last]), generation: null };
    const published = compatPublish(publish);
    const activeVersion = publish.hold.kind === "lease" ? [heldActiveVersionCleared(publish)] : [];
    // Ahead of the statements that move the session on, while the hold the rows were written under can still be seen.
    const results = await run([...activeVersion, ...statements, ...events.map((event) => whileHeld(event, publish)), ...published.statements]);
    const issued = results[statements.length + published.generationAt].rows[0]?.last_generation;
    if (issued === undefined) throw new HoldLost();
    return { results, generation: Number(issued) };
  }

  async deleteAsset(input: Parameters<AtomicWrites["deleteAsset"]>[0]) {
    const { asset, ifExpiredAt, ifCurrent } = input;
    const { steps, releaseIndex } = deleteAssetSteps(input, Date.now());
    const results = await this.events.batch(steps).catch(async (e: unknown) => {
      if (ifCurrent !== undefined && String(e).includes("NOT NULL constraint failed: assets.filename")) throw new NotCurrent();
      const needed = ifExpiredAt !== undefined
        && await queryFirst(this.db, `SELECT 1 FROM assets WHERE ${STILL_NEEDED}`, [asset.id, ifExpiredAt]).catch(() => null);
      throw needed ? new AssetStillNeeded() : e;
    });
    return { releasedSiteHosts: results[releaseIndex].rows.map(parseSiteHost) };
  }

  async deleteExpiredAssets({ assets, at }: Parameters<AtomicWrites["deleteExpiredAssets"]>[0]): Promise<string[]> {
    const now = Date.now();
    const deletes = assets.map((asset) => deleteAssetSteps({ ...asset, queuedAt: at, ifExpiredAt: at }, now));
    const results = await this.events.batch(deletes.flatMap(({ steps }) => steps));
    let end = 0;
    return assets.flatMap(({ asset: { id } }, i) => {
      end += deletes[i].resultCount;
      return results[end - 1].rowsAffected > 0 ? [id] : [];
    });
  }

  async deleteVersion({ version, usageScopes = [], cleanupPrefixes = [], queuedAt, rejected }: Parameters<AtomicWrites["deleteVersion"]>[0]): Promise<boolean> {
    const now = Date.now();
    const remove = version.version === 0 ? deleteOriginalSteps : deleteLaterSteps;
    try {
      const results = await this.events.batch([
        ...(rejected ? [] : deleteGuards(version)), ...remove(version, usageScopes, cleanupPrefixes.map((prefix) => ({ prefix, queuedAt: queuedAt ?? now })), now),
      ]);
      return results[results.length - 1].rowsAffected > 0;
    } catch (e) {
      throw await deleteRefusal(this.db, version).catch(() => null) ?? e;
    }
  }

  async saveJob({ job, asset, version, seen, needsOriginal }: Parameters<AtomicWrites["saveJob"]>[0]): Promise<boolean> {
    const mirrors: (SqlStatement | EventDraft)[] = [];
    if (asset && job.versionId) {
      mirrors.push({ sql: ASSET_EXPIRY_EXTEND_SQL, args: [asset.id, asset.expiresAt] });
    } else if (asset) {
      mirrors.push(assetStatusChanged(asset.id, asset.status ?? null));
      mirrors.push({ sql: ASSET_EXTRACTION_UPDATE_SQL, args: assetExtractionUpdateArgs(asset) });
    }
    if (version) {
      mirrors.push(versionStatusChanged(version.id, version.status ?? null));
      mirrors.push({ sql: VERSION_EXTRACTION_UPDATE_SQL, args: versionExtractionUpdateArgs(version) });
    }
    if (seen === undefined) {
      await this.events.batch([{ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) }, ...mirrors]);
      return true;
    }
    const unchanged = seen ? jobIsAsSeen(job.id, seen) : jobIsAbsent(job.id);
    const holds = needsOriginal ? both(unchanged, originalIsThere(job.assetId)) : unchanged;
    // The job goes last, because writing it ends the state the others ask for.
    const results = await this.events.batch([
      ...mirrors.map((step) => ("sql" in step ? updateOnlyIf(step, holds) : onlyIf(step, holds))),
      guarded({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) }, holds),
    ]);
    return results[results.length - 1].rowsAffected > 0;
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

/**
 * Delete an asset with all it has. Of the `resultCount` results, the one at
 * `releaseIndex` holds the site hosts it released, and the last one is of the
 * statement that removes its row.
 */
function deleteAssetSteps(
  { asset, usageScopes, cleanupPrefix, queuedAt, releasedAt, ifExpiredAt, ifCurrent }: Parameters<AtomicWrites["deleteAsset"]>[0], now: number,
): { steps: (SqlStatement | EventDraft)[]; releaseIndex: number; resultCount: number } {
  const statements: SqlStatement[] = ifExpiredAt === undefined ? [] : [{ sql: REQUIRE_EXPIRED_SQL, args: [asset.id, ifExpiredAt] }];
  const current = ifCurrent === undefined ? null : replacing(asset.id, ifCurrent, null)(1);
  // A NULL filename aborts the batch even when the asset itself has gone.
  if (current) statements.push({ sql: `INSERT INTO assets (id, filename) SELECT ?1, NULL WHERE NOT ${current.sql}`, args: current.args });
  statements.push(...(usageScopes ?? []).map((scope) => ({
    sql: USAGE_DECREMENT_FOR_ASSET_SQL,
    args: [scope, asset.id, now],
  })));
  // Released while the rows that hold the bytes still exist.
  statements.push(
    ...blobReleaseForAssetStatements(asset.id, now),
    classicRetireStatement("assets", asset.id, classicRetirement(asset, now), now),
    classicRetireForVersionsStatement(asset.id, SINGLE_UPLOAD_EXPIRY_SECONDS * 1000, now),
  );
  if (cleanupPrefix) statements.push({ sql: CLEANUP_PENDING_ADD_SQL, args: [cleanupPrefix, queuedAt ?? now] });
  const releaseIndex = statements.length;
  statements.push(
    { sql: SITE_HOSTS_RELEASE_BY_ASSET_SQL, args: [asset.id, releasedAt ?? now] },
    ...compatDeleteByAsset(asset, now),
    { sql: "DELETE FROM asset_versions WHERE asset_id = ?1", args: [asset.id] },
    { sql: "DELETE FROM assets WHERE id = ?1", args: [asset.id] },
  );
  return { steps: [siteHostsReleasedWithAsset(asset.id), assetDeleted(asset.id), ...statements], releaseIndex, resultCount: statements.length };
}

/** Delete a version from 1. The last statement is the one that removes its row. */
function deleteLaterSteps(version: AssetVersion, usageScopes: string[], cleanup: PendingPrefix[], now: number): (SqlStatement | EventDraft)[] {
  return [
    versionDeleted(version.id),
    ...usageScopes.map((scope) => ({
      sql: USAGE_DECREMENT_FOR_VERSION_SQL,
      args: [scope, version.size, version.id, now],
    })),
    ...blobReleaseForVersionStatements(version.id, now),
    classicRetireStatement("asset_versions", version.id, {
      key: originalKey({ ...version, blobKey: null }),
      since: linkOver(version.createdAt, now),
    }, now),
    ...cleanup.map(({ prefix, queuedAt }) => ({ sql: CLEANUP_PENDING_ADD_SQL, args: [prefix, queuedAt] })),
    raiseVersionMarkStatement(version.assetId),
    deletedVersionCleared(version),
    { sql: "UPDATE assets SET active_version_id = NULL WHERE id = ?1 AND active_version_id = ?2", args: [version.assetId, version.id] },
    { sql: "DELETE FROM asset_versions WHERE id = ?1", args: [version.id] },
  ];
}

/** Only when it is the version being deleted that was active. */
function deletedVersionCleared({ assetId, id }: AssetVersion): EventDraft {
  const event = activeVersionChanged(assetId, null);
  return { ...event, from: `${event.from} AND a.active_version_id = ?${event.args.length + 1}`, args: [...event.args, id] };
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

/** An overwrite with `replaces` is served as soon as it is stored. Does nothing without the version's row. */
function activeVersionCleared({ id, assetId }: { id: string; assetId: string }): (SqlStatement | EventDraft)[] {
  return [
    onlyIf(activeVersionChanged(assetId, null), rowExists("asset_versions", id)),
    {
      sql: "UPDATE assets SET active_version_id = NULL WHERE id = ?1 AND EXISTS (SELECT 1 FROM asset_versions WHERE id = ?2)",
      args: [assetId, id],
    },
  ];
}

/** Adds a condition to an `UPDATE ... WHERE`. */
function updateOnlyIf({ sql, args = [] }: SqlStatement, condition: SqlGuard): SqlStatement {
  const holds = condition(args.length + 1);
  return { sql: `${sql} AND ${holds.sql}`, args: [...args, ...holds.args] };
}

function jobIsAsSeen(id: string, { status, updatedAt }: Pick<Job, "status" | "updatedAt">): SqlGuard {
  return (first) => ({
    sql: `EXISTS (SELECT 1 FROM jobs WHERE id = ?${first} AND status = ?${first + 1} AND updated_at = ?${first + 2})`,
    args: [id, status, updatedAt],
  });
}

function jobIsAbsent(id: string): SqlGuard {
  return (first) => ({ sql: `NOT EXISTS (SELECT 1 FROM jobs WHERE id = ?${first})`, args: [id] });
}

function originalIsThere(assetId: string): SqlGuard {
  return (first) => ({ sql: `EXISTS (SELECT 1 FROM assets a WHERE a.id = ?${first} AND NOT ${ORIGINAL_GONE})`, args: [assetId] });
}

function both(one: SqlGuard, other: SqlGuard): SqlGuard {
  return (first) => {
    const a = one(first);
    const b = other(first + a.args.length);
    return { sql: `${a.sql} AND ${b.sql}`, args: [...a.args, ...b.args] };
  };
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
