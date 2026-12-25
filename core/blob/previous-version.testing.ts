/**
 * What the release before ADR-017 (cf5adf43) writes to the database and the
 * store, for tests in which it serves next to this one or is rolled back to.
 * Its statements are copied literally: they are history, and do not follow
 * changes to the ones in adapters/sql.
 */
import type { FileStorage, PresignedUrlGenerator, UploadSessionStore } from "../asset/repository";
import type { SqlClient, SqlStatement } from "../sql/port";

const ASSET_UPSERT_SQL =
  `INSERT OR REPLACE INTO assets
         (id, filename, content_type, size, created_at, expires_at,
          type, status, session_id, project_id, meta,
          active_version_id, description, user_meta,
          access, password_hash, password_salt, password_version, spa)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                 COALESCE((SELECT access FROM assets WHERE id = ?1), ?15),
                 (SELECT password_hash FROM assets WHERE id = ?1),
                 (SELECT password_salt FROM assets WHERE id = ?1),
                 COALESCE((SELECT password_version FROM assets WHERE id = ?1), 0),
                 COALESCE((SELECT spa FROM assets WHERE id = ?1), 0))`;

const VERSION_INSERT_SQL =
  `INSERT INTO asset_versions
         (id, asset_id, version, filename, content_type, size, created_at,
          type, status, meta, user_meta)
         VALUES (?1, ?2,
                 (SELECT COALESCE(MAX(version), 0) + 1 FROM asset_versions WHERE asset_id = ?2),
                 ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         RETURNING version`;

const USAGE_INCREMENT_SQL =
  `INSERT INTO storage_usage (scope, total_size, asset_count, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(scope) DO UPDATE SET
           total_size = total_size + ?2,
           asset_count = asset_count + ?3,
           updated_at = ?4`;

const USAGE_DECREMENT_FOR_ASSET_SQL =
  `UPDATE storage_usage
     SET total_size = MAX(0, total_size - ?2
           - (SELECT COALESCE(SUM(size), 0) FROM asset_versions WHERE asset_id = ?3)),
         asset_count = MAX(0, asset_count - 1),
         updated_at = ?4
     WHERE scope = ?1 AND EXISTS (SELECT 1 FROM assets WHERE id = ?3)`;

const SITE_HOSTS_RELEASE_BY_ASSET_SQL =
  `UPDATE site_hosts SET released_at = ?2, asset_id = NULL
     WHERE asset_id = ?1 AND released_at IS NULL`;

const CLEANUP_PENDING_ADD_SQL =
  "INSERT OR REPLACE INTO cleanup_pending (prefix, created_at) VALUES (?1, ?2)";

export interface PreviousVersionDeps {
  sql: SqlClient;
  storage: FileStorage;
  sessions: UploadSessionStore;
  presigned: PresignedUrlGenerator;
}

type NewFile = { data: Uint8Array; projectId: string; usageScopes: string[] };

const FILENAME = "f.bin";
const TYPE = "application/octet-stream";

export function previousVersion({ sql, storage, sessions, presigned }: PreviousVersionDeps) {
  const exists = async (table: string, id: string) =>
    (await sql.execute(`SELECT * FROM ${table} WHERE id = ?1`, [id])).rows.length > 0;
  const usage = (scopes: string[], size: number, assets: number): SqlStatement[] =>
    scopes.map((scope) => ({ sql: USAGE_INCREMENT_SQL, args: [scope, size, assets, Date.now()] }));
  const assetRow = (id: string, filename: string, size: number, createdAt: number, projectId: string): SqlStatement => ({
    sql: ASSET_UPSERT_SQL,
    args: [id, filename, TYPE, size, createdAt, 0, null, null, null, projectId, null, null, null, null, null],
  });
  const put = (key: string, data: Uint8Array) => storage.put(key, new Blob([new Uint8Array(data)]).stream(), TYPE, data.byteLength);
  const empty = async (prefix: string) => {
    for (const key of (await storage.list(prefix, {})).keys) await storage.delete(key);
  };

  return {
    async completeSession(id: string, usageScopes: string[]): Promise<void> {
      const session = await sessions.find(id);
      if (!session) return;
      if (await exists("assets", id)) return sessions.delete(id);
      const key = `assets/${id}/${session.filename}`;
      let head = await storage.head(key);
      if (!head && session.s3UploadId) {
        await presigned.completeMultipartUpload(key, session.s3UploadId, [{ partNumber: 1, etag: "e" }]);
        head = await storage.head(key);
      }
      if (!head) return;
      await sql.batch([assetRow(id, session.filename, head.size, session.createdAt, session.projectId!), ...usage(usageScopes, head.size, 1)]);
      await sessions.delete(id);
    },

    async upload(id: string, { data, projectId, usageScopes }: NewFile): Promise<void> {
      const key = `assets/${id}/${FILENAME}`;
      await put(key, data);
      try {
        await sql.batch([assetRow(id, FILENAME, data.byteLength, Date.now(), projectId), ...usage(usageScopes, data.byteLength, 1)]);
      } catch (e) {
        await storage.delete(key);
        throw e;
      }
    },

    async uploadVersion(assetId: string, id: string, { data, usageScopes }: NewFile): Promise<void> {
      if (!(await exists("assets", assetId))) return;
      const key = `assets/${assetId}/v/${id}/${FILENAME}`;
      await put(key, data);
      try {
        await sql.batch([
          { sql: VERSION_INSERT_SQL, args: [id, assetId, FILENAME, TYPE, data.byteLength, Date.now(), null, null, null, null] },
          ...usage(usageScopes, data.byteLength, 0),
        ]);
      } catch (e) {
        await storage.delete(key);
        throw e;
      }
    },

    async deleteAsset(id: string, size: number, usageScopes: string[]): Promise<void> {
      const prefix = `assets/${id}/`;
      await sql.batch([
        ...usageScopes.map((scope) => ({ sql: USAGE_DECREMENT_FOR_ASSET_SQL, args: [scope, size, id, Date.now()] })),
        { sql: SITE_HOSTS_RELEASE_BY_ASSET_SQL, args: [id, Date.now()] },
        { sql: "DELETE FROM compat_bindings WHERE asset_id = ?1", args: [id] },
        { sql: "DELETE FROM compat_hashes WHERE asset_id = ?1", args: [id] },
        { sql: "DELETE FROM asset_versions WHERE asset_id = ?1", args: [id] },
        { sql: "DELETE FROM assets WHERE id = ?1", args: [id] },
        { sql: CLEANUP_PENDING_ADD_SQL, args: [prefix, Date.now()] },
      ]);
      await empty(prefix);
      await sql.execute("DELETE FROM cleanup_pending WHERE prefix = ?1", [prefix]);
    },

    async deleteVersion(assetId: string, id: string): Promise<void> {
      if (!(await exists("asset_versions", id))) return;
      await sql.execute("DELETE FROM asset_versions WHERE id = ?1", [id]);
      await empty(`assets/${assetId}/v/${id}/`);
    },
  };
}
