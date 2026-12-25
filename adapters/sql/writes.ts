import { HoldLost, type AtomicWrites, type BlobAttach, type Published } from "../../core/asset/repository";
import type { CompatPublish } from "../../core/compat/repository";
import type { SqlClient, SqlResult, SqlStatement, SqlValue } from "../../core/sql/port";
import {
  ASSET_UPSERT_SQL, assetCreateArgs,
  ASSET_EXTRACTION_UPDATE_SQL, assetExtractionUpdateArgs,
  JOB_UPSERT_SQL, jobUpsertArgs,
  VERSION_INSERT_SQL, versionInsertArgs, assignedVersion,
  VERSION_EXTRACTION_UPDATE_SQL, versionExtractionUpdateArgs,
  USAGE_INCREMENT_SQL, usageIncrementArgs,
  USAGE_DECREMENT_FOR_ASSET_SQL,
  CLEANUP_PENDING_ADD_SQL,
} from "./stores";
import { parseSiteHost, SITE_HOSTS_RELEASE_BY_ASSET_SQL } from "./site-hosts";
import { compatDeleteByAsset, compatHolds, compatPublish } from "./compat";
import {
  blobAdoptStatements, blobAttachExistingStatements, blobAttachStatement, blobReleaseForAssetStatements,
  blobReleaseForVersionStatements, blobRetireStatement,
} from "./blob-refs";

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
  constructor(private db: SqlClient) {}

  async createAsset({ asset, job, verificationJob, usageScopes, publish, blob }: Parameters<AtomicWrites["createAsset"]>[0]): Promise<Published> {
    const statements: SqlStatement[] = [];
    // The job row first: the asset's `jobId` points at it.
    if (job) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) });
    if (verificationJob) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(verificationJob) });
    statements.push({ sql: ASSET_UPSERT_SQL, args: assetCreateArgs(asset) });
    statements.push(...usageStatements(usageScopes, asset.size, 1));
    const { generation } = await this.batchPublishing(statements, publish, blob);
    return { generation };
  }

  async createVersion({ version, job, usageScopes, publish, blob }: Parameters<AtomicWrites["createVersion"]>[0]) {
    const statements: SqlStatement[] = [];
    if (job) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) });
    const versionIndex = statements.length;
    statements.push({ sql: VERSION_INSERT_SQL, args: versionInsertArgs(version) });
    statements.push(...usageStatements(usageScopes, version.size, 0));
    const { results, generation } = await this.batchPublishing(statements, publish, blob);
    return { ...version, version: assignedVersion(results[versionIndex].rows), generation };
  }

  private async batchPublishing(
    rows: SqlStatement[], publish?: CompatPublish, blob?: BlobAttach,
  ): Promise<{ results: SqlResult[] } & Published> {
    const blobs = blob ? blobStatements(blob, publish) : [];
    if (!publish) return { results: await this.db.batch([...rows, ...blobs]), generation: null };
    const published = compatPublish(publish);
    const statements = [...rows.map((s) => guarded(s, (first) => compatHolds(publish, first))), ...blobs];
    const results = await this.db.batch([...statements, ...published.statements]);
    const issued = results[statements.length + published.generationAt].rows[0]?.last_generation;
    if (issued === undefined) throw new HoldLost();
    return { results, generation: Number(issued) };
  }

  async deleteAsset({ asset, usageScopes, cleanupPrefix, releasedAt }: Parameters<AtomicWrites["deleteAsset"]>[0]) {
    const now = Date.now();
    const statements: SqlStatement[] = (usageScopes ?? []).map((scope) => ({
      sql: USAGE_DECREMENT_FOR_ASSET_SQL,
      args: [scope, asset.size, asset.id, now],
    }));
    // Blob references are released while the rows that hold them still exist.
    statements.push(...blobReleaseForAssetStatements(asset.id, now));
    const releaseIndex = statements.length;
    statements.push(
      { sql: SITE_HOSTS_RELEASE_BY_ASSET_SQL, args: [asset.id, releasedAt ?? now] },
      ...compatDeleteByAsset(asset.id),
      { sql: "DELETE FROM asset_versions WHERE asset_id = ?1", args: [asset.id] },
      { sql: "DELETE FROM assets WHERE id = ?1", args: [asset.id] },
    );
    if (cleanupPrefix) statements.push({ sql: CLEANUP_PENDING_ADD_SQL, args: [cleanupPrefix, now] });
    const results = await this.db.batch(statements);
    return { releasedSiteHosts: results[releaseIndex].rows.map(parseSiteHost) };
  }

  async deleteVersion({ version, usageScopes }: Parameters<AtomicWrites["deleteVersion"]>[0]): Promise<boolean> {
    const now = Date.now();
    const statements: SqlStatement[] = [
      ...(usageScopes ?? []).map((scope) => ({
        sql: USAGE_DECREMENT_FOR_VERSION_SQL,
        args: [scope, version.size, version.id, now],
      })),
      ...blobReleaseForVersionStatements(version.id, now),
      { sql: "DELETE FROM asset_versions WHERE id = ?1", args: [version.id] },
    ];
    const results = await this.db.batch(statements);
    return results[results.length - 1].rowsAffected > 0;
  }

  async saveJob({ job, asset, version, seen }: Parameters<AtomicWrites["saveJob"]>[0]): Promise<boolean> {
    const mirrors: SqlStatement[] = [];
    if (asset) mirrors.push({ sql: ASSET_EXTRACTION_UPDATE_SQL, args: assetExtractionUpdateArgs(asset) });
    if (version) mirrors.push({ sql: VERSION_EXTRACTION_UPDATE_SQL, args: versionExtractionUpdateArgs(version) });
    const row: SqlStatement = { sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) };
    if (!seen) {
      await this.db.batch([row, ...mirrors]);
      return true;
    }
    const holds = (first: number) => ({
      sql: `EXISTS (SELECT 1 FROM jobs WHERE id = ?${first} AND status = ?${first + 1} AND updated_at = ?${first + 2})`,
      args: [job.id, seen.status, seen.updatedAt],
    });
    // The job goes last, because writing it ends the state the others ask for.
    const results = await this.db.batch([
      ...mirrors.map(({ sql, args = [] }) => {
        const guard = holds(args.length + 1);
        return { sql: `${sql} AND ${guard.sql}`, args: [...args, ...guard.args] };
      }),
      guarded(row, holds),
    ]);
    return results[results.length - 1].rowsAffected > 0;
  }

  async saveVerified({ job, assetId, sha256, adopt }: Parameters<AtomicWrites["saveVerified"]>[0]): Promise<void> {
    await this.db.batch([
      { sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) },
      { sql: "UPDATE assets SET sha256 = ?2, integrity = 'verified' WHERE id = ?1 AND integrity = 'pending'", args: [assetId, sha256] },
      // After the update, so the guard sees the hash this write records.
      ...(adopt ? blobAdoptStatements(assetId, adopt.ref, adopt.since, adopt.retire, Date.now()) : []),
    ]);
  }
}

/** An insert that happens only while the condition holds. `condition` gets the number of its first parameter. */
function guarded({ sql, args = [] }: SqlStatement, condition: (first: number) => { sql: string; args: SqlValue[] }): SqlStatement {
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

// A blob the upload wrote (or a claim it completes) is attached
// unconditionally; one it found already stored only while that blob still
// qualifies, failing the batch otherwise (ADR-017 §4). A classic object the
// row no longer needs is retired in the same batch.
function blobStatements(blob: BlobAttach, publish?: CompatPublish): SqlStatement[] {
  const now = Date.now();
  const held = publish && ((first: number) => compatHolds(publish, first));
  return [
    ...(blob.existing
      ? blobAttachExistingStatements(blob.ref, blob.existing.since, now, held)
      : [blobAttachStatement(blob.ref, blob.state, now, held)]),
    ...(blob.retire ? [blobRetireStatement(blob.retire, now, held)] : []),
  ];
}

function usageStatements(scopes: string[] | undefined, sizeBytes: number, assetCount: number): SqlStatement[] {
  const now = Date.now();
  return (scopes ?? []).map((scope) => ({
    sql: USAGE_INCREMENT_SQL,
    args: usageIncrementArgs(scope, sizeBytes, assetCount, now),
  }));
}
