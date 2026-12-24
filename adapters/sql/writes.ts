import { AssetGone, HoldLost, ProjectGone, type AtomicWrites, type Published } from "../../core/asset/repository";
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

/**
 * `AtomicWrites` over the SQL port: every composite write is one `batch()`,
 * which is atomic on D1 and one round trip on a Hrana server (ADR-012 §3).
 *
 * The statements are exactly the ones the individual stores issue — the SQL
 * lives in `stores.ts` and is shared, so the two paths cannot drift.
 */
export class SqlAtomicWrites implements AtomicWrites {
  constructor(private db: SqlClient) {}

  async createAsset({ asset, job, usageScopes, publish }: Parameters<AtomicWrites["createAsset"]>[0]): Promise<Published> {
    const statements: SqlStatement[] = [];
    // The job row first: the asset's `jobId` points at it.
    if (job) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) });
    const assetIndex = statements.length;
    statements.push({ sql: ASSET_UPSERT_SQL, args: assetCreateArgs(asset) });
    statements.push(...usageStatements(usageScopes, asset.size, 1));
    // A publish holds an upload session, which is deleted with its project.
    const { projectId } = asset;
    const inProject = projectId && !publish ? whileExists("projects", projectId, statements) : statements;
    const { results, generation } = await this.batchPublishing(inProject, publish);
    if (results[assetIndex].rowsAffected === 0) throw new ProjectGone();
    return { generation };
  }

  async createVersion({ version, job, usageScopes, publish }: Parameters<AtomicWrites["createVersion"]>[0]) {
    const statements: SqlStatement[] = [];
    if (job) statements.push({ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) });
    const versionIndex = statements.length;
    statements.push({ sql: VERSION_INSERT_SQL, args: versionInsertArgs(version) });
    statements.push(...usageStatements(usageScopes, version.size, 0));
    // A publish holds a lease on the asset's binding, which is deleted with the asset.
    const ofAsset = publish ? statements : whileExists("assets", version.assetId, statements);
    const { results, generation } = await this.batchPublishing(ofAsset, publish);
    if (results[versionIndex].rows.length === 0) throw new AssetGone();
    return { ...version, version: assignedVersion(results[versionIndex].rows), generation };
  }

  private async batchPublishing(statements: SqlStatement[], publish?: CompatPublish): Promise<{ results: SqlResult[] } & Published> {
    if (!publish) return { results: await this.db.batch(statements), generation: null };
    const published = compatPublish(publish);
    const results = await this.db.batch([...statements.map((s) => guarded(s, (param) => compatHolds(publish, param))), ...published.statements]);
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

  async saveJob({ job, asset, version }: Parameters<AtomicWrites["saveJob"]>[0]): Promise<void> {
    const statements: SqlStatement[] = [{ sql: JOB_UPSERT_SQL, args: jobUpsertArgs(job) }];
    if (asset) statements.push({ sql: ASSET_EXTRACTION_UPDATE_SQL, args: assetExtractionUpdateArgs(asset) });
    if (version) statements.push({ sql: VERSION_EXTRACTION_UPDATE_SQL, args: versionExtractionUpdateArgs(version) });
    await this.db.batch(statements);
  }
}

function whileExists(table: "projects" | "assets", id: string, statements: SqlStatement[]): SqlStatement[] {
  return statements.map((s) => guarded(s, (param) => ({ sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ?${param})`, args: [id] })));
}

function guarded(
  { sql, args = [] }: SqlStatement, condition: (firstParam: number) => { sql: string; args: SqlValue[] },
): SqlStatement {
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
