/**
 * The repository layer over the `SqlClient` port (ADR-012 §3).
 *
 * Nothing here is Cloudflare-specific: the dialect is SQLite and the transport
 * is whatever `SqlClient` is handed in — D1 on Cloudflare
 * (`adapters/cloudflare/sql.ts`), `node:sqlite` on the Node runtime
 * (`adapters/memory/sqlite-node.ts`). That is why these files live in
 * `adapters/sql/` rather than under a provider directory.
 */
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";
import type {
  AccessChange, AssetProtection, ListOptions, ListResult, ListScope, MetadataStore, OpenAccess, StorageUsage, StorageUsageStore, ServedAsset, VersionStore,
} from "../../core/asset/repository";
import type { Job, JobType } from "../../core/job/model";
import type { JobStore } from "../../core/job/repository";
import type { Project } from "../../core/project/model";
import type { DeleteProjectResult, ProjectListScope, ProjectStore } from "../../core/project/repository";
import type { Workspace } from "../../core/workspace/model";
import { WorkspaceGone, type DeleteWorkspaceResult, type WorkspaceAdmin, type WorkspaceStore } from "../../core/workspace/repository";
import type { Member } from "../../core/member/model";
import type { MemberAdmin, MemberStore } from "../../core/member/repository";
import { MAX_RETRIES } from "../../core/job/retry-budget";
import { NO_QUOTAS, type StorageQuotas } from "../../core/usage/quota";
import { workspaceUsageScope } from "../../core/usage/scope";
import { admitSession, admitUsage } from "./usage";
import type { Row, SqlClient, SqlResult, SqlValue } from "../../core/sql/port";
import { compatDeleteByProject } from "./compat";
import { storageKey } from "../../core/asset/usecase/shared";
import { CLEANUP_REQUEUE, EXPIRED } from "./cleanup";
import { ORIGINAL_GONE, originalUserMetaSteps, VERSION_ROWS } from "./original-versions";
import { rowToModel, modelToRow, encodeCursor, decodeCursor, queryAll, queryFirst } from "./helpers";
import { EventRecorder } from "./events";
import {
  activeVersionChanged, assetAccessChanged, assetDeleted, assetStatusChanged, assetUpdated, versionCreated, versionDeleted,
  versionStatusChanged, versionUpdated,
} from "./event-drafts";

// Meta keys: fields stored in the JSON `meta` column instead of dedicated columns.
// `hosting` is ADR-013 C3's parsed `_headers` / `_redirects` — system metadata
// in the ADR-005 sense, which is exactly what this column is for, so it needs
// no migration and no new column.
const ASSET_META_KEYS = ["contentEncoding", "originalSize", "archiveFormat", "fileCount", "extractedSize", "jobId", "hosting", "container", "thumbnails"];
const VERSION_META_KEYS = ["contentEncoding", "originalSize", "archiveFormat", "fileCount", "extractedSize", "jobId", "hosting", "container", "storeEtag", "thumbnails"];
const JOB_META_KEYS = [
  "completedAt",
  "startedAt",
  "error",
  "totalFiles",
  "fileCount",
  "failedFiles",
  "extractedSize",
  "retryFileCount",
  "restarts",
  "retryExtractedSize",
  "failureClass",
  "lastRun",
];

// Cap unbounded list results so a runaway workspace/project doesn't ship the
// whole table on every request. Real pagination on these endpoints is tracked
// for a future change; for now we hard-cap to keep the API safe.
const MEMBER_LIST_LIMIT = 200;
const PROJECT_LIST_LIMIT = 200;

// Workspace ids travel as one JSON parameter so D1's 100-parameter limit never
// caps how many workspaces a caller may belong to.
function buildScopeClause(scope: ListScope): { clause: string; binds: SqlValue[] } {
  switch (scope.kind) {
    case "session":
      return { clause: "session_id = ?1", binds: [scope.sessionId] };
    case "project":
      return { clause: "project_id = ?1", binds: [scope.projectId] };
    case "workspace":
      return {
        clause: "project_id IN (SELECT id FROM projects WHERE workspace_id = ?1)",
        binds: [scope.workspaceId],
      };
    case "visible":
      return {
        clause:
          "project_id IN (SELECT id FROM projects WHERE workspace_id IN (SELECT value FROM json_each(?1))" +
          " OR (workspace_id IS NULL AND owner_id = ?2))",
        binds: [JSON.stringify(scope.workspaceIds), scope.ownerId],
      };
  }
}

// ---------------------------------------------------------------------------
// SqlWorkspaceStore
// ---------------------------------------------------------------------------

export class SqlWorkspaceStore implements WorkspaceStore, WorkspaceAdmin {
  constructor(private db: SqlClient) {}

  async save(workspace: Workspace): Promise<void> {
    const row = modelToRow(workspace as unknown as Record<string, unknown>);
    await this.db.execute(
      `INSERT OR REPLACE INTO workspaces (id, name, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4)`,
      [row.id, row.name, row.created_at, row.updated_at] as SqlValue[],
    );
  }

  async find(id: string): Promise<Workspace | null> {
    const row = await queryFirst(this.db, "SELECT * FROM workspaces WHERE id = ?1", [id]);
    return row ? rowToModel<Workspace>(row) : null;
  }

  async findMany(ids: string[]): Promise<Workspace[]> {
    const rows = await queryAll(this.db, "SELECT * FROM workspaces WHERE id IN (SELECT value FROM json_each(?1))", [JSON.stringify(ids)]);
    return rows.map((r) => rowToModel<Workspace>(r));
  }

  async delete(id: string): Promise<DeleteWorkspaceResult> {
    const hasProjects = "EXISTS (SELECT 1 FROM projects WHERE workspace_id = ?1)";
    const [, , , left] = await this.db.batch([
      { sql: `DELETE FROM members WHERE workspace_id = ?1 AND NOT ${hasProjects}`, args: [id] },
      { sql: `DELETE FROM storage_usage WHERE scope = ?2 AND NOT ${hasProjects}`, args: [id, workspaceUsageScope(id)] },
      { sql: `DELETE FROM workspaces WHERE id = ?1 AND NOT ${hasProjects}`, args: [id] },
      { sql: `SELECT ${hasProjects} AS has_projects`, args: [id] },
    ]);
    return Number(left.rows[0].has_projects) ? "has_projects" : "deleted";
  }
}

// ---------------------------------------------------------------------------
// SqlMemberStore
// ---------------------------------------------------------------------------

export class SqlMemberStore implements MemberStore, MemberAdmin {
  constructor(private db: SqlClient, private callerId: string | null) {}

  async save(member: Member): Promise<void> {
    const row = modelToRow(member as unknown as Record<string, unknown>);
    await this.db.execute(
      `INSERT OR REPLACE INTO members (workspace_id, user_id, role, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      [row.workspace_id, row.user_id, row.role, row.created_at, row.updated_at] as SqlValue[],
    );
  }

  async find(workspaceId: string, userId: string): Promise<Member | null> {
    const row = await queryFirst(
      this.db,
      "SELECT * FROM members WHERE workspace_id = ?1 AND user_id = ?2",
      [workspaceId, userId],
    );
    return row ? rowToModel<Member>(row) : null;
  }

  async list(workspaceId: string): Promise<Member[]> {
    const rows = await queryAll(
      this.db,
      "SELECT * FROM members WHERE workspace_id = ?1 ORDER BY created_at LIMIT ?2",
      [workspaceId, MEMBER_LIST_LIMIT],
    );
    return rows.map((r) => rowToModel<Member>(r));
  }

  async listForCaller(): Promise<Member[]> {
    if (this.callerId === null) return [];
    const rows = await queryAll(
      this.db,
      "SELECT * FROM members WHERE user_id = ?1 ORDER BY created_at",
      [this.callerId],
    );
    return rows.map((r) => rowToModel<Member>(r));
  }

  async delete(workspaceId: string, userId: string): Promise<void> {
    await this.db.execute(
      "DELETE FROM members WHERE workspace_id = ?1 AND user_id = ?2",
      [workspaceId, userId],
    );
  }
}

// ---------------------------------------------------------------------------
// SqlProjectStore
// ---------------------------------------------------------------------------

export class SqlProjectStore implements ProjectStore {
  constructor(private db: SqlClient) {}

  async save(project: Project, options?: { workspaceMustExist?: boolean }): Promise<void> {
    const row = modelToRow(project as unknown as Record<string, unknown>);
    const condition = options?.workspaceMustExist ? "WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?6)" : "";
    const { rowsAffected } = await this.db.execute(
      `INSERT OR REPLACE INTO projects (id, name, created_at, updated_at, owner_id, workspace_id)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6 ${condition}`,
      [row.id, row.name, row.created_at, row.updated_at, row.owner_id, row.workspace_id ?? null] as SqlValue[],
    );
    if (rowsAffected === 0) throw new WorkspaceGone();
  }

  async find(id: string): Promise<Project | null> {
    const row = await queryFirst(this.db, "SELECT * FROM projects WHERE id = ?1", [id]);
    return row ? rowToModel<Project>(row) : null;
  }

  async list(scope: ProjectListScope): Promise<Project[]> {
    const rows = scope.kind === "workspace"
      ? await queryAll(
        this.db,
        "SELECT * FROM projects WHERE workspace_id = ?1 ORDER BY created_at DESC LIMIT ?2",
        [scope.workspaceId, PROJECT_LIST_LIMIT],
      )
      : await queryAll(
        this.db,
        `SELECT * FROM projects WHERE owner_id = ?1
           AND ((?2 AND workspace_id IS NULL) OR workspace_id IN (SELECT value FROM json_each(?3)))
           ORDER BY created_at DESC LIMIT ?4`,
        [scope.ownerId, Number(scope.withoutWorkspace), JSON.stringify(scope.memberOf), PROJECT_LIST_LIMIT],
      );
    return rows.map((r) => rowToModel<Project>(r));
  }

  async delete(id: string): Promise<DeleteProjectResult> {
    const hasAssets = "EXISTS (SELECT 1 FROM assets WHERE project_id = ?1)";
    const results = await this.db.batch([
      ...compatDeleteByProject(id, `NOT ${hasAssets}`),
      { sql: `DELETE FROM storage_usage WHERE scope = 'project:' || ?1 AND NOT ${hasAssets}`, args: [id] },
      { sql: `DELETE FROM projects WHERE id = ?1 AND NOT ${hasAssets}`, args: [id] },
      { sql: `SELECT ${hasAssets} AS has_assets`, args: [id] },
    ]);
    return Number(results[results.length - 1].rows[0].has_assets) ? "has_assets" : "deleted";
  }
}

// ---------------------------------------------------------------------------
// SqlJobStore
// ---------------------------------------------------------------------------

/** The row tuple written by `INSERT OR REPLACE INTO jobs`, shared with the batch writer. */
export const JOB_UPSERT_SQL =
  `INSERT OR REPLACE INTO jobs
         (id, asset_id, type, status, created_at, updated_at, retry_count, session_id, project_id, version_id, meta)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`;

export function jobUpsertArgs(job: Job): SqlValue[] {
  const row = modelToRow(job as unknown as Record<string, unknown>, JOB_META_KEYS);
  return [
    row.id, row.asset_id, row.type, row.status,
    row.created_at, row.updated_at, row.retry_count ?? 0,
    row.session_id ?? null, row.project_id ?? null, row.version_id ?? null, row.meta ?? null,
  ] as SqlValue[];
}

/** The same write, only while the job has the status ?12 and the update time ?13. */
const JOB_REPLACE_SQL =
  `INSERT OR REPLACE INTO jobs
         (id, asset_id, type, status, created_at, updated_at, retry_count, session_id, project_id, version_id, meta)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
         WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?1 AND status = ?12 AND updated_at = ?13)`;

/** Affects no row when the job is not as it was `seen`. */
export function jobReplace(seen: Pick<Job, "status" | "updatedAt">, next: Job): { sql: string; args: SqlValue[] } {
  return { sql: JOB_REPLACE_SQL, args: [...jobUpsertArgs(next), seen.status, seen.updatedAt] };
}

/** `triedAt` is only for the order of `listRetriable`, and the API answers a job as it is read. */
function rowToJob(row: Record<string, unknown>): Job {
  const { triedAt: _, ...job } = rowToModel<Job & { triedAt?: number }>(row, JOB_META_KEYS);
  return job;
}

export class SqlJobStore implements JobStore {
  constructor(private db: SqlClient) {}

  async save(job: Job): Promise<void> {
    await this.db.execute(JOB_UPSERT_SQL, jobUpsertArgs(job));
  }

  async replace(seen: Pick<Job, "status" | "updatedAt">, next: Job): Promise<boolean> {
    const { sql, args } = jobReplace(seen, next);
    return (await this.db.execute(sql, args)).rowsAffected > 0;
  }

  async find(id: string): Promise<Job | null> {
    const row = await queryFirst(this.db, "SELECT * FROM jobs WHERE id = ?1", [id]);
    return row ? rowToJob(row) : null;
  }

  async findForAsset(assetId: string, type: JobType): Promise<Job | null> {
    const row = await queryFirst(this.db, "SELECT * FROM jobs WHERE asset_id = ?1 AND type = ?2 ORDER BY created_at DESC LIMIT 1", [assetId, type]);
    return row ? rowToJob(row) : null;
  }

  async delete(id: string): Promise<void> {
    await this.db.execute("DELETE FROM jobs WHERE id = ?1", [id]);
  }

  async list(options: ListOptions): Promise<ListResult<Job>> {
    const limit = options.limit ?? 20;
    const { clause, binds } = buildScopeClause(options.scope);
    let bindIdx = binds.length + 1;

    let cursorClause = "";
    if (options.cursor) {
      const decoded = decodeCursor(options.cursor);
      if (decoded) {
        cursorClause = ` AND (created_at < ?${bindIdx} OR (created_at = ?${bindIdx} AND id < ?${bindIdx + 1}))`;
        binds.push(decoded.createdAt, decoded.id);
        bindIdx += 2;
      }
    }

    const sql = `SELECT * FROM jobs WHERE ${clause}${cursorClause} ORDER BY created_at DESC, id DESC LIMIT ?${bindIdx}`;
    binds.push(limit + 1);

    const rows = await queryAll(this.db, sql, binds);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(rowToJob);
    const cursor = hasMore && items.length > 0
      ? encodeCursor(items[items.length - 1].createdAt, items[items.length - 1].id)
      : undefined;

    return { items, cursor };
  }

  async listRetriable(stuckThresholdMs: number, maxRetries: number, limit: number = 50): Promise<Job[]> {
    const stuckBefore = Date.now() - stuckThresholdMs;
    // `retry_count <= ?1` (not <) admits jobs at the budget boundary so the
    // handler can mark them permanently failed; the handler then stores
    // maxRetries + 1 to take them out of this pool for good. The progress
    // clause re-admits any job whose fileCount/extractedSize moved past the
    // markers captured at its last re-enqueue — the handler resets the budget
    // for those (a death after progress is not the same failure repeating).
    //
    // A job that was given up and then reports once more is `running` again
    // with no budget left. It is admitted so that the handler closes it: until
    // then it would keep an expired asset alive.
    //
    // `pending` is gated by the stuck threshold like `running`: a pending job
    // whose launch keeps failing on container capacity is actively retried by
    // the queue with backoff, and each failed attempt touches updated_at
    // (extraction/handler.ts). Picking pending jobs up immediately would
    // duplicate that work and burn the cron's retry budget while the queue is
    // still on it. `failed` stays immediate — the container reported a real
    // failure and there is no queue message in flight anymore.
    //
    // The list of statuses only repeats what the conditions after it say. With
    // it `idx_jobs_type_status` leaves out the finished jobs, nearly all of them.
    //
    // The jobs of one batch were tried at the same time. Between them chance
    // decides, so one that ends the run each time does not always come first.
    const rows = await queryAll(
      this.db,
      `SELECT * FROM jobs
         WHERE type IN ('archive-extraction', 'integrity-verification', 'integrity-backfill')
           AND status IN ('pending', 'running', 'failed')
           AND (retry_count <= ?1 OR status <> 'failed'
                OR COALESCE(json_extract(meta, '$.fileCount'), 0) >
                   COALESCE(json_extract(meta, '$.retryFileCount'), 0)
                OR COALESCE(json_extract(meta, '$.extractedSize'), 0) >
                   COALESCE(json_extract(meta, '$.retryExtractedSize'), 0))
           AND (status = 'failed'
                OR (status IN ('pending', 'running') AND updated_at < ?2))
         ORDER BY MAX(updated_at, COALESCE(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.triedAt') END, 0)) ASC, random()
         LIMIT ?3`,
      [maxRetries, stuckBefore, limit],
    );
    return rows.map(rowToJob);
  }

  async markTried(jobs: Pick<Job, "id" | "updatedAt">[], at: number): Promise<void> {
    // Apart from `updated_at`, which would put a stuck job off by the whole
    // threshold. A later save drops the key, and moves `updated_at` instead.
    await this.db.execute(
      `UPDATE jobs SET meta = json_set(CASE WHEN json_valid(meta) THEN meta ELSE '{}' END, '$.triedAt', ?2)
         WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?1))
           AND EXISTS (SELECT 1 FROM json_each(?1) WHERE json_extract(value, '$.id') = jobs.id AND json_extract(value, '$.updatedAt') = jobs.updated_at)`,
      [JSON.stringify(jobs.map(({ id, updatedAt }) => ({ id, updatedAt }))), at],
    );
  }

  async listStuckAssets(limit: number): Promise<Job[]> {
    // `extracting` captures the running-phase drift; `pending` catches the
    // rarer case where the first (running) mirror write was lost too. Only
    // extraction jobs mirror onto `status`: a completed verification job says
    // nothing about extraction (ADR-017 §2).
    const rows = await queryAll(
      this.db,
      `SELECT j.* FROM jobs j
         JOIN assets a ON a.id = j.asset_id
         WHERE j.status = 'completed'
           AND j.type = 'archive-extraction'
           AND j.version_id IS NULL
           AND a.status IN ('pending', 'extracting')
           AND NOT ${ORIGINAL_GONE}
         ORDER BY j.updated_at ASC
         LIMIT ?1`,
      [limit],
    );
    return rows.map(rowToJob);
  }
}

// ---------------------------------------------------------------------------
// SqlMetadataStore
// ---------------------------------------------------------------------------

/**
 * The `INSERT OR REPLACE INTO assets` statement, shared with the batch writer.
 *
 * The password columns (ADR-013 B7) and `spa` (ADR-013 C1) are carried over
 * from the existing row
 * by subquery rather than bound from the model. `INSERT OR REPLACE` deletes and
 * re-inserts, so any column the statement does not name would be reset to its
 * default, which would quietly unprotect an asset saved again. A job-status
 * change does not come through here: see `ASSET_EXTRACTION_UPDATE_SQL`.
 * SQLite evaluates the `VALUES` expressions before the replace, so the
 * subqueries see the row being replaced.
 *
 * `access` is `COALESCE(existing, ?19)`, so an existing row's mode always
 * wins. Only a create sets it (`assetCreateArgs` binds ?19), and only
 * `SqlMetadataStore.setProtection` changes it later.
 *
 * `sha256` / `integrity` (ADR-017) are written from the model when it carries
 * them and kept from the existing row otherwise, so an upsert built from a
 * model that predates the columns cannot erase a recorded hash. A `verified`
 * row keeps both no matter what the model says: a copy read while
 * verification was still `pending` must not undo the verdict.
 *
 * `blob_key` and `store_etag` (ADR-017 §3, §4): an existing row's value always
 * wins over the model's, so a rewrite from a copy that lacks the field cannot
 * point the row at other bytes or change its entity tag.
 *
 * The columns of version 0 (migration 0017) are carried over like the password.
 * Once it is deleted, a copy read before that cannot bring its size or blob
 * back: they would be subtracted and released again with the asset.
 */
export const ASSET_UPSERT_SQL =
  `INSERT OR REPLACE INTO assets
         (id, filename, content_type, size, created_at, expires_at,
          type, status, session_id, project_id, meta,
          active_version_id, description, user_meta,
          access, password_hash, password_salt, password_version, spa,
          sha256, integrity, blob_key, store_etag,
          original_version_id, original_user_meta, original_deleted_at, version_mark)
         VALUES (?1, ?2, ?3,
                 CASE WHEN (SELECT original_deleted_at FROM assets WHERE id = ?1) IS NULL THEN ?4 ELSE 0 END,
                 ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                 COALESCE((SELECT access FROM assets WHERE id = ?1), ?19),
                 (SELECT password_hash FROM assets WHERE id = ?1),
                 (SELECT password_salt FROM assets WHERE id = ?1),
                 COALESCE((SELECT password_version FROM assets WHERE id = ?1), 0),
                 COALESCE((SELECT spa FROM assets WHERE id = ?1), 0),
                 CASE WHEN (SELECT integrity FROM assets WHERE id = ?1) = 'verified'
                      THEN (SELECT sha256 FROM assets WHERE id = ?1)
                      ELSE COALESCE(?15, (SELECT sha256 FROM assets WHERE id = ?1)) END,
                 CASE WHEN (SELECT integrity FROM assets WHERE id = ?1) = 'verified'
                      THEN 'verified'
                      ELSE COALESCE(?16, (SELECT integrity FROM assets WHERE id = ?1)) END,
                 CASE WHEN (SELECT original_deleted_at FROM assets WHERE id = ?1) IS NULL
                      THEN COALESCE((SELECT blob_key FROM assets WHERE id = ?1), ?17) END,
                 COALESCE((SELECT store_etag FROM assets WHERE id = ?1), ?18),
                 (SELECT original_version_id FROM assets WHERE id = ?1),
                 (SELECT original_user_meta FROM assets WHERE id = ?1),
                 (SELECT original_deleted_at FROM assets WHERE id = ?1),
                 COALESCE((SELECT version_mark FROM assets WHERE id = ?1), 0))`;

/**
 * The same row for a create, which never replaces one: a write that is
 * repeated, or that lost to another for the same ID, fails as a whole instead
 * of counting the asset and its blob twice.
 */
export const ASSET_INSERT_SQL = ASSET_UPSERT_SQL.replace("INSERT OR REPLACE", "INSERT");

export function assetUpsertArgs(asset: Omit<AssetMetadata, "access">): SqlValue[] {
  return [...assetRowArgs(asset), null];
}

export function assetCreateArgs(asset: AssetMetadata): SqlValue[] {
  return [...assetRowArgs(asset), asset.access ?? null];
}

function assetRowArgs(asset: Omit<AssetMetadata, "access">): SqlValue[] {
  const { userMeta, currentVersion: _cv, versionCount: _vc, originalDeleted: _od, ...rest } =
    asset as AssetMetadata & Record<string, unknown>;
  const row = modelToRow(rest as Record<string, unknown>, ASSET_META_KEYS);
  return [
    row.id, row.filename, row.content_type, row.size,
    row.created_at, row.expires_at,
    row.type ?? null, row.status ?? null,
    row.session_id ?? null, row.project_id ?? null, row.meta ?? null,
    row.active_version_id ?? null, row.description ?? null,
    userMeta ? JSON.stringify(userMeta) : null,
    row.sha256 ?? null, row.integrity ?? null, row.blob_key ?? null, row.store_etag ?? null,
  ] as SqlValue[];
}

/** SQL twin of `checkExpiryChange` in `core/asset/usecase/set-expiry.ts`. */
const expiryAllows = (to: string) => `(project_id IS NOT NULL OR expires_at <= 0 OR (${to} > 0 AND ${to} <= expires_at))`;

export class SqlMetadataStore implements MetadataStore {
  constructor(private db: SqlClient, private events = EventRecorder.off(db)) {}

  async save(asset: Omit<AssetMetadata, "access">, _ttlSeconds: number): Promise<void> {
    await this.db.execute(ASSET_UPSERT_SQL, assetUpsertArgs(asset));
  }

  async find(id: string): Promise<AssetMetadata | null> {
    const row = await queryFirst(this.db, "SELECT * FROM assets WHERE id = ?1", [id]);
    if (!row) return null;
    return parseAssetRow(row);
  }

  async update(
    id: string,
    patch: { activeVersionId?: string | null; expiresAt?: number; description?: string; userMeta?: Record<string, unknown>; spa?: boolean },
    options?: { checkExpiry: true },
  ): Promise<boolean> {
    const sets: string[] = [];
    const binds: SqlValue[] = [];
    let idx = 1;
    let allowed = "";

    if (patch.activeVersionId !== undefined) {
      sets.push(`active_version_id = ?${idx++}`);
      binds.push(patch.activeVersionId ?? null);
    }
    if (patch.expiresAt !== undefined) {
      if (options?.checkExpiry) allowed = ` AND ${expiryAllows(`?${idx}`)}`;
      sets.push(`expires_at = ?${idx++}`);
      binds.push(patch.expiresAt);
    }
    if (patch.description !== undefined) {
      sets.push(`description = ?${idx++}`);
      binds.push(patch.description);
    }
    if (patch.userMeta !== undefined) {
      sets.push(`user_meta = ?${idx++}`);
      binds.push(patch.userMeta ? JSON.stringify(patch.userMeta) : null);
    }
    // SQLite has no boolean type; the column is the 0/1 integer the migration
    // declares (ADR-013 C1).
    if (patch.spa !== undefined) {
      sets.push(`spa = ?${idx++}`);
      binds.push(patch.spa ? 1 : 0);
    }

    if (sets.length === 0) return true;

    const sql = `UPDATE assets SET ${sets.join(", ")} WHERE id = ?${idx}${allowed}`;
    binds.push(id);
    const changes = ([
      { field: "description", column: "a.description", to: patch.description },
      { field: "expiresAt", column: "a.expires_at", to: patch.expiresAt },
      { field: "spa", column: "a.spa", to: patch.spa === undefined ? undefined : Number(patch.spa) },
      { field: "userMeta", column: "a.user_meta", to: patch.userMeta && JSON.stringify(patch.userMeta) },
    ] as const).flatMap(({ to, ...change }) => (to === undefined ? [] : [{ ...change, to }]));
    // An update that `allowed` stops is of an asset without a project, which records no events.
    const [result] = await this.events.batch([
      ...(patch.activeVersionId !== undefined ? [activeVersionChanged(id, patch.activeVersionId)] : []),
      ...(changes.length > 0 ? [assetUpdated(id, changes)] : []),
      { sql, args: binds },
    ]);
    return result.rowsAffected > 0;
  }

  async findProtection(id: string): Promise<AssetProtection | null> {
    const row = await queryFirst(
      this.db,
      "SELECT password_hash, password_salt, password_version FROM assets WHERE id = ?1",
      [id],
    );
    if (!row) return null;
    const hash = row.password_hash as string | null;
    const salt = row.password_salt as string | null;
    if (!hash || !salt) return null;
    return { hash, salt, version: Number(row.password_version ?? 0) };
  }

  async setProtection(
    id: string,
    value: AccessChange,
  ): Promise<void> {
    if (value.access !== "password") {
      // The counter survives: a cookie minted at version N must not become
      // valid again when the asset is protected a second time.
      await this.events.batch([assetAccessChanged(id, value.access), {
        sql: "UPDATE assets SET access = ?1, password_hash = NULL, password_salt = NULL WHERE id = ?2",
        args: [value.access, id],
      }]);
      return;
    }
    // The increment happens in the statement, so two concurrent rotations both
    // move the counter and neither can hand back a version the other issued.
    await this.events.batch([assetAccessChanged(id, "password"), {
      sql: `UPDATE assets
          SET access = 'password', password_hash = ?1, password_salt = ?2,
              password_version = password_version + 1
        WHERE id = ?3`,
      args: [value.hash, value.salt, id],
    }]);
  }

  async setAccessIfStill(id: string, from: OpenAccess, to: OpenAccess): Promise<boolean> {
    const reads = from === "public" ? "(access IS NULL OR access = 'public')" : "access = 'restricted'";
    const [result] = await this.events.batch([assetAccessChanged(id, to, reads), {
      sql: `UPDATE assets SET access = ?1, password_hash = NULL, password_salt = NULL WHERE id = ?2 AND ${reads}`,
      args: [to, id],
    }]);
    return result.rowsAffected > 0;
  }

  async delete(id: string): Promise<void> {
    await this.events.batch([assetDeleted(id), { sql: "DELETE FROM assets WHERE id = ?1", args: [id] }]);
  }

  async updateExtraction(asset: AssetMetadata): Promise<void> {
    await this.events.batch([
      assetStatusChanged(asset.id, asset.status ?? null),
      { sql: ASSET_EXTRACTION_UPDATE_SQL, args: assetExtractionUpdateArgs(asset) },
    ]);
  }

  async list(options: ListOptions): Promise<ListResult<AssetMetadata>> {
    const limit = options.limit ?? 20;
    const { clause, binds } = buildScopeClause(options.scope);
    let bindIdx = binds.length + 1;

    let cursorClause = "";
    if (options.cursor) {
      const decoded = decodeCursor(options.cursor);
      if (decoded) {
        cursorClause = ` AND (created_at < ?${bindIdx} OR (created_at = ?${bindIdx} AND id < ?${bindIdx + 1}))`;
        binds.push(decoded.createdAt, decoded.id);
        bindIdx += 2;
      }
    }

    const sql = `SELECT * FROM assets WHERE ${clause}${cursorClause} ORDER BY created_at DESC, id DESC LIMIT ?${bindIdx}`;
    binds.push(limit + 1);

    const rows = await queryAll(this.db, sql, binds);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((r) => parseAssetRow(r));
    const cursor = hasMore && items.length > 0
      ? encodeCursor(items[items.length - 1].createdAt, items[items.length - 1].id)
      : undefined;

    return { items, cursor };
  }

  /** Without the assets an extraction still needs: they would fill the page and hold up the others. */
  async listExpired(now: number, limit: number): Promise<AssetMetadata[]> {
    const rows = await queryAll(
      this.db,
      `SELECT * FROM assets WHERE ${EXPIRED} LIMIT ?2`,
      [now, limit],
    );
    return rows.map((r) => parseAssetRow(r));
  }
}

/**
 * A row of `assets` as the domain sees it.
 *
 * `rowToModel` copies every column it is given, so the two secret columns are
 * removed here — once, in the one function every read goes through — instead of
 * being stripped again at each route that serialises an asset. `access` itself
 * stays: it is public information, and the caller needs it to know that a
 * credentialed fetch is required (ADR-013 B7).
 */
function parseAssetRow(row: Record<string, unknown>): AssetMetadata {
  const userMetaStr = row.user_meta as string | null;
  const model = rowToModel<AssetMetadata & Record<string, unknown>>(row, ASSET_META_KEYS);
  if (userMetaStr) {
    try { model.userMeta = JSON.parse(userMetaStr); } catch { /* ignore */ }
  }
  delete model.passwordHash;
  delete model.passwordSalt;
  delete model.passwordVersion;
  // Version 0 is read through `VERSION_ROWS`; the asset itself only says when it is gone.
  delete model.originalVersionId;
  delete model.originalUserMeta;
  delete model.originalDeletedAt;
  delete model.versionMark;
  // The second sign is for a row an older release rewrote (`ORIGINAL_GONE`).
  if (row.original_deleted_at != null || (row.integrity === "verified" && row.sha256 == null)) model.originalDeleted = true;
  // NULL is the default, and the default is public. Any other unknown value,
  // a mode a newer deployment wrote or a typo, fails closed: read as
  // `password`, it is challenged, and with no hash on the row it answers 503.
  model.access = model.access == null || model.access === "public"
    ? "public"
    : model.access === "restricted" ? "restricted" : "password";
  // SQLite stores the flag as 0/1 (ADR-013 C1); the domain sees a boolean, so
  // nothing downstream has to remember that `0` is falsy but `"0"` would not be.
  model.spa = Number(row.spa ?? 0) === 1;
  dropNullIntegrity(model);
  if (model.storeEtag == null) delete model.storeEtag;
  return model;
}

/**
 * NULL `sha256` / `integrity` means "stored before ADR-017"; the API omits the
 * fields rather than sending nulls the schema does not allow. NULL `blob_key`
 * means the classic layout, which the model expresses as an absent field.
 */
function dropNullIntegrity(model: { sha256?: string | null; integrity?: string | null; blobKey?: string | null }): void {
  if (model.sha256 == null) delete model.sha256;
  if (model.integrity == null) delete model.integrity;
  if (model.blobKey == null) delete model.blobKey;
}

// ---------------------------------------------------------------------------
// SqlVersionStore (ADR-005)
// ---------------------------------------------------------------------------

// Assign the per-asset version number inside the INSERT via a subquery.
// Two concurrent uploaders would otherwise race between SELECT MAX and
// INSERT OR REPLACE, and the late writer would silently delete the
// early writer's row while its R2 object lingered as an orphan.
// A deleted version's number is not given out again (`version_mark`).
export const VERSION_INSERT_SQL =
  `INSERT INTO asset_versions
         (id, asset_id, version, filename, content_type, size, created_at,
          type, status, meta, user_meta, sha256, integrity, blob_key)
         VALUES (?1, ?2,
                 (SELECT MAX(COALESCE((SELECT version_mark FROM assets WHERE id = ?2), 0), COALESCE(MAX(version), 0)) + 1
                    FROM asset_versions WHERE asset_id = ?2),
                 ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         RETURNING version`;

export function versionInsertArgs(version: AssetVersion): SqlValue[] {
  const { userMeta, ...rest } = version as AssetVersion & Record<string, unknown>;
  const row = modelToRow(rest as Record<string, unknown>, VERSION_META_KEYS);
  return [
    row.id, row.asset_id, row.filename, row.content_type,
    row.size, row.created_at,
    row.type ?? null, row.status ?? null, row.meta ?? null,
    userMeta ? JSON.stringify(userMeta) : null,
    row.sha256 ?? null, row.integrity ?? null, row.blob_key ?? null,
  ] as SqlValue[];
}

/** Read the version number assigned by `VERSION_INSERT_SQL`'s RETURNING clause. */
export function assignedVersion(rows: Record<string, unknown>[]): number {
  const value = rows[0]?.version;
  if (typeof value !== "number") {
    throw new Error("versions.save: no version returned from INSERT RETURNING");
  }
  return value;
}

/**
 * The fields an extraction job mirrors onto its asset: `status`, the job's
 * results in `meta`, and `expires_at` for a demo asset's extended expiry.
 * An UPDATE, never an upsert: a mirror read before a delete and written after
 * it must leave the asset deleted. Naming only these columns also keeps an
 * edit to the asset's other fields that landed after the mirror's read. The
 * expiry only ever moves later, and only on a demo asset that has one. The job
 * is version 0's, so an asset that lost it stays as it is.
 */
export const ASSET_EXTRACTION_UPDATE_SQL =
  `UPDATE assets SET status = ?2, meta = ?3,
     expires_at = CASE WHEN project_id IS NULL AND expires_at > 0 THEN MAX(expires_at, ?4) ELSE expires_at END
     WHERE id = ?1 AND original_deleted_at IS NULL`;

export function assetExtractionUpdateArgs(asset: AssetMetadata): SqlValue[] {
  const row = modelToRow(asset as unknown as Record<string, unknown>, ASSET_META_KEYS);
  return [row.id, row.status ?? null, row.meta ?? null, row.expires_at] as SqlValue[];
}

/**
 * What a version's extraction job may change on the asset: the expiry of a demo
 * asset, which only ever moves later. The status and `meta` belong to the
 * asset's own job, whose report may land after this job's read of the row.
 */
export const ASSET_EXPIRY_EXTEND_SQL =
  "UPDATE assets SET expires_at = MAX(expires_at, ?2) WHERE id = ?1 AND project_id IS NULL AND expires_at > 0";

/** The fields a version's extraction job mirrors onto it. */
export const VERSION_EXTRACTION_UPDATE_SQL =
  `UPDATE asset_versions SET status = ?2, meta = ?3 WHERE id = ?1`;

export function versionExtractionUpdateArgs(version: AssetVersion): SqlValue[] {
  const row = modelToRow(version as unknown as Record<string, unknown>, VERSION_META_KEYS);
  return [row.id, row.status ?? null, row.meta ?? null] as SqlValue[];
}

/**
 * The version an asset serves, as two lookups by index. An active version that
 * is gone does not count. The latest is selected with its number: SQLite takes
 * the order from the index only when the query returns the column it sorts by,
 * and otherwise reads every version of the asset.
 */
const SERVED_VERSION_ID = `(SELECT id FROM ${VERSION_ROWS} WHERE id = (SELECT active_version_id FROM assets WHERE id = ?1)),
  (SELECT id FROM (SELECT id, version FROM ${VERSION_ROWS} WHERE asset_id = ?1 ORDER BY version DESC LIMIT 1))`;

export class SqlVersionStore implements VersionStore {
  constructor(private db: SqlClient, private events = EventRecorder.off(db)) {}

  async save(version: AssetVersion): Promise<AssetVersion> {
    const [{ rows }] = await this.events.batch([
      { sql: VERSION_INSERT_SQL, args: versionInsertArgs(version) },
      versionCreated(version.id, version.contentType),
    ]);
    return { ...version, version: assignedVersion(rows) };
  }

  async find(id: string): Promise<AssetVersion | null> {
    const row = await queryFirst(this.db, `SELECT * FROM ${VERSION_ROWS} WHERE id = ?1`, [id]);
    if (!row) return null;
    return parseVersionRow(row);
  }

  async findByAssetId(assetId: string, options?: { limit?: number; cursor?: string }): Promise<ListResult<AssetVersion>> {
    const limit = options?.limit ?? 20;
    const binds: SqlValue[] = [assetId];
    let bindIdx = 2;
    let cursorCondition = "";

    // The cursor's number is the version's, the order of the list. Uploads
    // finish in any order, so `created_at` can disagree with it.
    if (options?.cursor) {
      const decoded = decodeCursor(options.cursor);
      if (decoded) {
        cursorCondition = ` AND version < ?${bindIdx}`;
        binds.push(decoded.createdAt);
        bindIdx += 1;
      }
    }

    const sql = `SELECT * FROM ${VERSION_ROWS} WHERE asset_id = ?1${cursorCondition} ORDER BY version DESC LIMIT ?${bindIdx}`;
    binds.push(limit + 1);

    const rows = await queryAll(this.db, sql, binds);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((r) => parseVersionRow(r));
    const cursor = hasMore && items.length > 0
      ? encodeCursor(items[items.length - 1].version, items[items.length - 1].id)
      : undefined;

    return { items, cursor };
  }

  async findLatest(assetId: string): Promise<AssetVersion | null> {
    const row = await queryFirst(
      this.db,
      `SELECT * FROM ${VERSION_ROWS} WHERE asset_id = ?1 ORDER BY version DESC LIMIT 1`,
      [assetId],
    );
    if (!row) return null;
    return parseVersionRow(row);
  }

  async findServed(id: string): Promise<ServedAsset | null> {
    const [[asset], [version]] = await this.readTogether(id, [
      `SELECT * FROM assets WHERE id = COALESCE((SELECT id FROM assets WHERE id = ?1), (SELECT asset_id FROM ${VERSION_ROWS} WHERE id = ?1))`,
      `SELECT * FROM ${VERSION_ROWS} WHERE id = COALESCE(${SERVED_VERSION_ID}, ?1)`,
    ]);
    return asset ? { asset: parseAssetRow(asset), version: version ? parseVersionRow(version) : null } : null;
  }

  async findCurrent(assetId: string): Promise<(ServedAsset & { count: number }) | null> {
    const [[asset], [version]] = await this.readTogether(assetId, [
      "SELECT * FROM assets WHERE id = ?1",
      `SELECT *, (SELECT COUNT(*) FROM ${VERSION_ROWS} WHERE asset_id = ?1) AS cnt
         FROM ${VERSION_ROWS} WHERE id = COALESCE(${SERVED_VERSION_ID})`,
    ]);
    if (!asset) return null;
    if (!version) return { asset: parseAssetRow(asset), version: null, count: 0 };
    const { cnt, ...row } = version;
    return { asset: parseAssetRow(asset), version: parseVersionRow(row), count: Number(cnt) };
  }

  /** A batch is one transaction, so its reads see the same state. */
  private async readTogether(id: string, queries: string[]): Promise<Row[][]> {
    return (await this.db.batch(queries.map((sql) => ({ sql, args: [id] })))).map(({ rows }) => rows);
  }

  async findByAssetAndNumber(assetId: string, version: number): Promise<AssetVersion | null> {
    const row = await queryFirst(
      this.db,
      `SELECT * FROM ${VERSION_ROWS} WHERE asset_id = ?1 AND version = ?2`,
      [assetId, version],
    );
    if (!row) return null;
    return parseVersionRow(row);
  }

  async update(id: string, patch: Partial<Pick<AssetVersion, 'status' | 'userMeta'>>): Promise<void> {
    const sets: string[] = [];
    const binds: SqlValue[] = [];
    let idx = 1;

    if (patch.status !== undefined) {
      sets.push(`status = ?${idx++}`);
      binds.push(patch.status);
    }
    if (patch.userMeta !== undefined) {
      sets.push(`user_meta = ?${idx++}`);
      binds.push(patch.userMeta ? JSON.stringify(patch.userMeta) : null);
    }

    if (sets.length === 0) return;

    const sql = `UPDATE asset_versions SET ${sets.join(", ")} WHERE id = ?${idx}`;
    binds.push(id);
    const original = patch.userMeta !== undefined ? originalUserMetaSteps(id, patch.userMeta && JSON.stringify(patch.userMeta)) : [];
    await this.events.batch([
      ...(patch.status !== undefined ? [versionStatusChanged(id, patch.status)] : []),
      ...(patch.userMeta !== undefined
        ? [versionUpdated(id, [{ field: "userMeta", column: "v.user_meta", to: patch.userMeta && JSON.stringify(patch.userMeta) }])]
        : []),
      { sql, args: binds },
      // The `status` of version 0 is the asset's own (`MetadataStore.updateExtraction`).
      ...original,
    ]);
  }

  async delete(id: string): Promise<void> {
    await this.events.batch([versionDeleted(id), { sql: "DELETE FROM asset_versions WHERE id = ?1", args: [id] }]);
  }

  async listUnverified(before: number, maxJobs: number, limit: number): Promise<AssetVersion[]> {
    const rows = await queryAll(
      this.db,
      `SELECT v.* FROM asset_versions AS v
        WHERE v.integrity = 'pending' AND v.created_at < ?1
          AND NOT EXISTS (SELECT 1 FROM jobs AS j
                           WHERE j.version_id = v.id AND j.type = 'integrity-verification'
                             AND (j.status IN ('pending', 'running') OR (j.status = 'failed' AND j.retry_count <= ?2)))
          AND (SELECT COUNT(*) FROM jobs AS j WHERE j.version_id = v.id AND j.type = 'integrity-verification') < ?3
        ORDER BY v.created_at LIMIT ?4`,
      [before, MAX_RETRIES, maxJobs, limit],
    );
    return rows.map(parseVersionRow);
  }

  async deleteByAssetId(assetId: string): Promise<{ totalSize: number; count: number }> {
    // First sum up sizes for storage accounting
    const row = await queryFirst(
      this.db,
      "SELECT COALESCE(SUM(size), 0) as total_size, COUNT(*) as count FROM asset_versions WHERE asset_id = ?1",
      [assetId],
    );
    const totalSize = row?.total_size as number ?? 0;
    const count = row?.count as number ?? 0;

    await this.db.execute("DELETE FROM asset_versions WHERE asset_id = ?1", [assetId]);
    return { totalSize, count };
  }

  async count(assetId: string): Promise<number> {
    const row = await queryFirst(
      this.db,
      `SELECT COUNT(*) as cnt FROM ${VERSION_ROWS} WHERE asset_id = ?1`,
      [assetId],
    );
    return row?.cnt as number ?? 0;
  }
}

function parseVersionRow(row: Record<string, unknown>): AssetVersion {
  const userMetaStr = row.user_meta as string | null;
  const model = rowToModel<AssetVersion>(row, VERSION_META_KEYS);
  if (userMetaStr) {
    try { model.userMeta = JSON.parse(userMetaStr); } catch { /* ignore */ }
  }
  dropNullIntegrity(model);
  // `originalKey` builds a version's classic key from its ID, which is not where version 0 lies.
  if (model.version === 0) model.blobKey ??= storageKey(model.assetId, model.filename);
  return model;
}

// ---------------------------------------------------------------------------
// SqlCleanupPendingStore (SCA-02)
// ---------------------------------------------------------------------------

import type { CleanupPendingStore, PendingCleanup, Waiting } from "../../core/cleanup/repository";

/** Shared with the batch writer's asset delete. */
export const CLEANUP_PENDING_ADD_SQL =
  `INSERT INTO cleanup_pending (prefix, created_at) VALUES (?1, ?2) ${CLEANUP_REQUEUE}`;

export class SqlCleanupPendingStore implements CleanupPendingStore {
  constructor(private db: SqlClient) {}

  async add(prefix: string): Promise<void> {
    await this.db.execute(CLEANUP_PENDING_ADD_SQL, [prefix, Date.now()]);
  }

  async list(limit: number): Promise<PendingCleanup[]> {
    const rows = await queryAll(
      this.db,
      "SELECT prefix, created_at FROM cleanup_pending ORDER BY created_at ASC LIMIT ?1",
      [limit],
    );
    return rows.map((row) => ({ prefix: row.prefix as string, createdAt: row.created_at as number }));
  }

  async remove(prefix: string, queuedBy: number): Promise<void> {
    await this.db.execute("DELETE FROM cleanup_pending WHERE prefix = ?1 AND created_at <= ?2", [prefix, queuedBy]);
  }

  async backlog(now: number): Promise<{ expired: Waiting; queued: Waiting }> {
    const [expired, queued] = await this.db.batch([
      { sql: `SELECT COUNT(*) AS count, MIN(expires_at) AS since FROM assets WHERE ${EXPIRED}`, args: [now] },
      { sql: "SELECT COUNT(*) AS count, MIN(created_at) AS since FROM cleanup_pending" },
    ]);
    const waiting = ({ rows: [row] }: SqlResult): Waiting => ({ count: row.count as number, since: (row.since as number | null) ?? now });
    return { expired: waiting(expired), queued: waiting(queued) };
  }
}

// ---------------------------------------------------------------------------
// SqlStorageUsageStore (ADR-004)
// ---------------------------------------------------------------------------

/** The storage-usage upsert, shared with the batch writer. */
export const USAGE_INCREMENT_SQL =
  `INSERT INTO storage_usage (scope, total_size, asset_count, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(scope) DO UPDATE SET
           total_size = total_size + ?2,
           asset_count = asset_count + ?3,
           updated_at = ?4`;

export function usageIncrementArgs(scope: string, sizeBytes: number, assetCount: number, now = Date.now()): SqlValue[] {
  return [scope, sizeBytes, assetCount, now];
}

// Runs before the asset's version and asset rows are deleted: it reads their
// sizes, and the EXISTS guard skips it once the asset is gone.
export const USAGE_DECREMENT_FOR_ASSET_SQL =
  `UPDATE storage_usage
     SET total_size = MAX(0, total_size - (SELECT size FROM assets WHERE id = ?2)
           - (SELECT COALESCE(SUM(size), 0) FROM asset_versions WHERE asset_id = ?2)),
         asset_count = MAX(0, asset_count - 1),
         updated_at = ?3
     WHERE scope = ?1 AND EXISTS (SELECT 1 FROM assets WHERE id = ?2)`;

export class SqlStorageUsageStore implements StorageUsageStore {
  constructor(private db: SqlClient, private quotas: StorageQuotas = NO_QUOTAS) {}

  async admit(scopes: string[], sizeBytes: number, upload?: string): Promise<void> {
    await admitUsage(this.db, this.quotas, scopes, sizeBytes, upload);
  }

  async admitSession(scopes: string[], sizeBytes: number): Promise<number | null> {
    return admitSession(this.db, this.quotas, scopes, sizeBytes);
  }

  async get(scope: string): Promise<StorageUsage | null> {
    const row = await queryFirst(this.db, "SELECT total_size, asset_count, updated_at FROM storage_usage WHERE scope = ?1", [scope]);
    return row ? rowToModel<StorageUsage>(row) : null;
  }

  async increment(scope: string, sizeBytes: number, assetCount: number): Promise<void> {
    await this.db.execute(USAGE_INCREMENT_SQL, usageIncrementArgs(scope, sizeBytes, assetCount));
  }

  async decrement(scope: string, sizeBytes: number, assetCount: number): Promise<void> {
    await this.db.execute(
      `UPDATE storage_usage
         SET total_size = MAX(0, total_size - ?2),
             asset_count = MAX(0, asset_count - ?3),
             updated_at = ?4
         WHERE scope = ?1`,
      [scope, sizeBytes, assetCount, Date.now()],
    );
  }
}
