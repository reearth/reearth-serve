/**
 * The ledger of stored originals over the `SqlClient` port (ADR-017 §3, §5;
 * migration 0013).
 *
 * `SqlBlobRefStore` holds the transitions that happen outside a row write.
 * The statements that ride inside `SqlAtomicWrites` live here too, so every
 * statement that touches `blob_refs` is in one file.
 */
import { NO_ARCHIVE_SETTINGS } from "../../core/asset/archive-settings";
import { detectArchiveFormat } from "../../core/asset/model";
import type { BlobAdoption, OriginalSource } from "../../core/asset/repository";
import { containerIndexKey } from "../../core/asset/usecase/shared";
import { BLOB_GRACE_MS, BLOB_PREFIX, type BlobRefKey, type ClassicKey, type Retirement } from "../../core/blob/model";
import type { BlobRef, BlobRefStore, BlobState, ExpiredUpload, Sweepable } from "../../core/blob/repository";
import type { Row, SqlClient, SqlStatement, SqlValue } from "../../core/sql/port";
import { NO_QUOTAS, type ReservedRoom, type StorageQuotas } from "../../core/usage/quota";
import { queryAll, queryFirst } from "./helpers";
import { UploadHolds } from "./upload-holds";

// ---------------------------------------------------------------------------
// Statements used by SqlAtomicWrites
// ---------------------------------------------------------------------------

/**
 * An extra condition for a statement, built for the parameter number its
 * arguments start at. When it does not hold, the statement does nothing and
 * the batch goes on.
 */
export type SqlGuard = (firstParam: number) => { sql: string; args: SqlValue[] };

const ALWAYS: SqlGuard = () => ({ sql: "TRUE", args: [] });

/** There is no asset or version `id`. */
function noRow(id: string): SqlGuard {
  return (first) => ({
    sql: `NOT EXISTS (SELECT 1 FROM assets WHERE id = ?${first}) AND NOT EXISTS (SELECT 1 FROM asset_versions WHERE id = ?${first})`,
    args: [id],
  });
}

/**
 * Fail the batch unless `key` is in `state` and, if that is `ready`, still
 * shared (`stopReuse` takes its hash). D1 has no interactive
 * transaction and SQLite's `RAISE()` works only inside triggers, so the
 * failure is a row whose NULL `state` the NOT NULL constraint refuses.
 */
function requireState(key: string, state: BlobState, now: number, guard: SqlGuard): SqlStatement {
  const g = guard(4);
  return {
    sql: `INSERT INTO blob_refs (key, ref_count, state, created_at, updated_at)
            SELECT ?1, 0, NULL, ?3, ?3
             WHERE NOT EXISTS (SELECT 1 FROM blob_refs WHERE key = ?1 AND state = ?2 AND (state <> 'ready' OR sha256 IS NOT NULL)) AND ${g.sql}`,
    args: [key, state, now, ...g.args],
  };
}

/** One more row references `ref.key`: from this upload's reservation, or from a `ready` blob. */
function attach(ref: BlobRefKey, from: "uploading" | "ready", now: number, guard: SqlGuard): SqlStatement[] {
  const g = guard(3);
  return [
    requireState(ref.key, from, now, guard),
    {
      sql: `UPDATE blob_refs SET ref_count = ref_count + 1, state = 'ready', zero_since = NULL, updated_at = ?2
             WHERE key = ?1 AND ${g.sql}`,
      args: [ref.key, now, ...g.args],
    },
  ];
}

/** Fail the batch, as `requireState` does, if the ledger has a row for `key`. */
function requireUnknown(key: string, now: number, guard: SqlGuard): SqlStatement {
  const g = guard(3);
  return {
    sql: `INSERT INTO blob_refs (key, ref_count, state, created_at, updated_at)
            SELECT ?1, 0, NULL, ?2, ?2 WHERE EXISTS (SELECT 1 FROM blob_refs WHERE key = ?1) AND ${g.sql}`,
    args: [key, now, ...g.args],
  };
}

/** End a reservation whose key the ledger need not remember. */
function useUp(key: string, now: number, guard: SqlGuard): SqlStatement[] {
  const g = guard(2);
  return [
    requireState(key, "uploading", now, guard),
    { sql: `DELETE FROM blob_refs WHERE key = ?1 AND ${g.sql}`, args: [key, ...g.args] },
  ];
}

/**
 * What retiring does to a key the ledger knows. A reservation ends here. A
 * sweep that is deleting the object may be done with it before a late write
 * lands, so its row starts over; one that is `retired` already stays as it is.
 */
const ON_KNOWN_KEY =
  `ON CONFLICT(key) DO UPDATE SET
     state = 'retired', zero_since = MAX(zero_since, excluded.zero_since), updated_at = excluded.updated_at
   WHERE state IN ('uploading', 'cancelled', 'deleting')`;

/** Record an object no row uses for deletion after its grace period. */
function retire({ key, since }: Retirement, now: number, guard: SqlGuard): SqlStatement {
  const g = guard(4);
  return {
    sql: `INSERT INTO blob_refs (key, ref_count, state, zero_since, created_at, updated_at)
            SELECT ?1, 0, 'retired', ?2, ?3, ?3 WHERE ${g.sql}
          ${ON_KNOWN_KEY}`,
    args: [key, since, now, ...g.args],
  };
}

/** The key that the upload behind a new row had reserved for its bytes. */
export function reservedKey(original: OriginalSource): string {
  switch (original.kind) {
    case "classic":
    case "unreserved": return original.key;
    case "written": return original.ref.key;
    case "shared": return original.reservation;
    case "adopted": return original.retire.key;
  }
}

/**
 * The statements that entitle a new row to its bytes (`OriginalSource`), in
 * the batch that inserts it.
 */
export function originalStatements(original: OriginalSource, now: number, guard: SqlGuard = ALWAYS): SqlStatement[] {
  switch (original.kind) {
    case "classic":
      return useUp(original.key, now, guard);
    case "unreserved":
      return [requireUnknown(original.key, now, guard)];
    case "written":
      return attach(original.ref, "uploading", now, guard);
    case "shared":
      return [
        ...attach(original.ref, "ready", now, guard),
        requireState(original.reservation, "uploading", now, guard),
        // Not dropped: made again, it would let the row write be repeated after its row was deleted.
        retire({ key: original.reservation, since: now }, now, guard),
      ];
    case "adopted":
      return [
        original.reserved ? requireState(original.retire.key, "uploading", now, guard) : requireUnknown(original.retire.key, now, guard),
        ...attach(original.ref, "ready", now, guard),
        retire(original.retire, now, guard),
      ];
  }
}

/**
 * Switch an existing asset row from its classic object to a blob with the
 * same bytes, in the batch that settles its verification. Every step is
 * guarded by one condition, evaluated before the last step changes it: the
 * asset still exists, has no `blob_key`, and its hash is the blob's. A row
 * that was deleted, or adopted already, makes them all do nothing.
 */
export function blobAdoptStatements(assetId: string, { ref, retire: classic }: BlobAdoption, now: number): SqlStatement[] {
  const stillClassic: SqlGuard = (first) => ({
    sql: `EXISTS (SELECT 1 FROM assets WHERE id = ?${first} AND blob_key IS NULL AND sha256 = ?${first + 1})`,
    args: [assetId, ref.sha256],
  });
  return [
    ...attach(ref, "ready", now, stillClassic),
    retire(classic, now, stillClassic),
    {
      sql: "UPDATE assets SET blob_key = ?1 WHERE id = ?2 AND blob_key IS NULL AND sha256 = ?3",
      args: [ref.key, assetId, ref.sha256],
    },
  ];
}

/** Retire the classic original of a row that still uses it, before the row is deleted in the same batch. */
export function classicRetireStatement(table: "assets" | "asset_versions", rowId: string, classic: Retirement, now: number): SqlStatement {
  return retire(classic, now, (first) => ({
    sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ?${first} AND blob_key IS NULL)`,
    args: [rowId],
  }));
}

/** The same for version 0, whose row stays. Before the statement that ends version 0. */
export function classicRetireForOriginalStatement(versionId: string, classic: Retirement, now: number): SqlStatement {
  return retire(classic, now, (first) => ({
    sql: `EXISTS (SELECT 1 FROM assets WHERE original_version_id = ?${first} AND original_deleted_at IS NULL AND blob_key IS NULL)`,
    args: [versionId],
  }));
}

/**
 * Retire the classic originals of an asset's versions that an upload URL may
 * still write, before the rows are deleted in the same batch. A version is
 * created when its upload completes, so its URL expires at most `urlLifetime`
 * after that. A write that started before then may end later, so a version
 * counts as recent for `BLOB_GRACE_MS` more. Older ones get no record: an
 * asset can have thousands.
 */
export function classicRetireForVersionsStatement(assetId: string, urlLifetime: number, now: number): SqlStatement {
  return {
    sql: `INSERT INTO blob_refs (key, ref_count, state, zero_since, created_at, updated_at)
            SELECT 'assets/' || asset_id || '/v/' || id || '/' || filename, 0, 'retired', MAX(?3, created_at + ?2), ?3, ?3
              FROM asset_versions WHERE asset_id = ?1 AND blob_key IS NULL AND created_at + ?2 + ?4 > ?3
          ${ON_KNOWN_KEY}`,
    args: [assetId, urlLifetime, now, BLOB_GRACE_MS],
  };
}

// The keys an asset's rows hold: its own and every version's.
const ASSET_BLOB_KEYS =
  `SELECT blob_key FROM assets WHERE id = ?1 AND blob_key IS NOT NULL
   UNION ALL
   SELECT blob_key FROM asset_versions WHERE asset_id = ?1 AND blob_key IS NOT NULL`;

/**
 * Release every reference an asset's rows hold, before those rows are
 * deleted in the same batch. Computed from the rows themselves rather than
 * from a list the caller read earlier, so a version created in between is
 * counted too. They are counted once for all blobs, not once per blob: an asset
 * can have thousands of versions, and the database waits for this batch.
 * A blob that reaches zero starts its grace period.
 */
export function blobReleaseForAssetStatements(assetId: string, now: number): SqlStatement[] {
  return [
    {
      sql: `UPDATE blob_refs
               SET ref_count = MAX(0, ref_count - held.uses), updated_at = ?2
              FROM (SELECT blob_key, COUNT(*) AS uses FROM (${ASSET_BLOB_KEYS}) GROUP BY blob_key) held
             WHERE key = held.blob_key`,
      args: [assetId, now],
    },
    {
      sql: `UPDATE blob_refs SET zero_since = ?2
             WHERE ref_count = 0 AND zero_since IS NULL AND key IN (${ASSET_BLOB_KEYS})`,
      args: [assetId, now],
    },
  ];
}

/** Release the reference one version row holds, before it is deleted in the same batch. */
export function blobReleaseForVersionStatements(versionId: string, now: number): SqlStatement[] {
  const key = "(SELECT blob_key FROM asset_versions WHERE id = ?1)";
  return [
    {
      sql: `UPDATE blob_refs SET ref_count = MAX(0, ref_count - 1), updated_at = ?2 WHERE key = ${key}`,
      args: [versionId, now],
    },
    {
      sql: `UPDATE blob_refs SET zero_since = ?2 WHERE ref_count = 0 AND zero_since IS NULL AND key = ${key}`,
      args: [versionId, now],
    },
  ];
}

/**
 * Which of the keys in ?1 (`sweepKeys`) an asset or version row uses as its
 * classic original: the rule of `originalKey` (core/blob/model.ts) for a row
 * with no `blob_key`. An asset whose version 0 was deleted uses none. A release that does not know the ledger writes such rows
 * without telling it.
 */
const USED_AS_CLASSIC =
  `SELECT 'assets/' || a.id || '/' || a.filename FROM json_each(?1) k JOIN assets a ON a.id = json_extract(k.value, '$.asset')
     WHERE COALESCE(a.blob_key, '') = '' AND a.original_deleted_at IS NULL
   UNION ALL
   SELECT 'assets/' || v.asset_id || '/v/' || v.id || '/' || v.filename
     FROM json_each(?1) k JOIN asset_versions v ON v.id = json_extract(k.value, '$.version')
     WHERE COALESCE(v.blob_key, '') = ''`;

/**
 * Whether the row that the classic key of the `blob_refs` row at hand is made
 * from is there. Unlike `USED_AS_CLASSIC` this holds for a row with a blob too.
 */
const HAS_ROW = `(
  EXISTS (SELECT 1 FROM assets a
           WHERE a.id = ${segment("substr(blob_refs.key, 8)")}
             AND blob_refs.key = 'assets/' || a.id || '/' || a.filename AND a.original_deleted_at IS NULL)
  OR EXISTS (SELECT 1 FROM asset_versions v
           WHERE v.id = ${segment("substr(blob_refs.key, instr(blob_refs.key, '/v/') + 3)")}
             AND blob_refs.key = 'assets/' || v.asset_id || '/v/' || v.id || '/' || v.filename))`;

/** The part of `path` before its first slash. Both are SQL. */
function segment(path: string): string {
  return `substr(${path}, 1, instr(${path}, '/') - 1)`;
}

// How many rows name the blob of the `blob_refs` row at hand.
const ROWS_NAMING =
  `((SELECT COUNT(*) FROM assets WHERE blob_key = blob_refs.key) + (SELECT COUNT(*) FROM asset_versions WHERE blob_key = blob_refs.key))`;

const SWEEP_KEYS = "SELECT json_extract(value, '$.key') FROM json_each(?1)";

/** One JSON parameter, so D1's 100-parameter cap never limits a page. */
function sweepKeys(keys: string[]): string {
  return JSON.stringify(keys.map((key) => {
    const [, asset = "", , version = ""] = key.split("/");
    return { key, asset, version, index: unclaimedIndexKey(key) };
  }));
}

/** The index an upload may have written for the classic zip at `key`, before the row that would use both. */
function unclaimedIndexKey(key: string): string | undefined {
  if (key.startsWith(BLOB_PREFIX) || detectArchiveFormat(key, NO_ARCHIVE_SETTINGS) !== "zip") return undefined;
  return containerIndexKey(key.slice(0, key.lastIndexOf("/")));
}

// ---------------------------------------------------------------------------
// SqlBlobRefStore
// ---------------------------------------------------------------------------

/**
 * How late a reservation may reach the database. One that lands after the sweep
 * dropped its key would bring the key back without its object, and the row write
 * would accept it. The sweep comes a day after a reservation at the earliest;
 * the hours in between cover clocks that differ and an upload that waited
 * before it reserved.
 */
const RESERVATION_LATENESS_MS = 60 * 60 * 1000;

const SWEEP_STATES = ["deleting", "ready", "retired", "uploading", "cancelled"] as const satisfies readonly BlobState[];

export class SqlBlobRefStore implements BlobRefStore {
  private readonly holds: UploadHolds;

  constructor(private db: SqlClient, quotas: StorageQuotas = NO_QUOTAS) {
    this.holds = new UploadHolds(db, quotas);
  }

  async find(key: string): Promise<BlobRef | null> {
    const row = await queryFirst(this.db, "SELECT * FROM blob_refs WHERE key = ?1", [key]);
    return row ? parseBlobRef(row) : null;
  }

  async findReusable(scope: string, sha256: string): Promise<BlobRefKey | null> {
    const row = await queryFirst(
      this.db,
      "SELECT key FROM blob_refs WHERE scope = ?1 AND sha256 = ?2 AND state = 'ready' AND ref_count > 0 LIMIT 1",
      [scope, sha256],
    );
    return row ? { key: row.key as string, scope, sha256 } : null;
  }

  async stopReuse(key: string, now: number): Promise<void> {
    await this.db.execute("UPDATE blob_refs SET sha256 = NULL, updated_at = ?2 WHERE key = ?1 AND state = 'ready'", [key, now]);
  }

  async reserve(object: BlobRefKey | ClassicKey, since: number, room?: ReservedRoom): Promise<void> {
    const unused = "rowId" in object ? noRow(object.rowId)(7) : ALWAYS(7);
    const now = Date.now();
    const insert = {
      sql: `INSERT INTO blob_refs (key, scope, sha256, ref_count, state, zero_since, created_at, updated_at)
         SELECT ?1, ?2, ?3, 0, 'uploading', ?4, ?5, ?5 WHERE unixepoch() * 1000 < ?6 AND ${unused.sql}`,
      args: ["scope" in object ? [object.key, object.scope, object.sha256] : [object.key, null, null], since, now, now + RESERVATION_LATENESS_MS, unused.args].flat(),
    };
    const holds = room ? this.holds.take(object.key, room) : [];
    const [result] = holds.length === 0 ? [await this.db.execute(insert.sql, insert.args)] : await this.db.batch([insert, ...holds]).catch(async (e: unknown) => {
      throw await this.holds.refusal(e, async () => room!.usageScopes);
    });
    if (result.rowsAffected === 0) throw new Error(`${object.key} already has a row, or the reservation came too late: more than an hour, by the database's clock`);
  }

  async giveUp(keys: string[], rowId: string, now: number): Promise<void> {
    const objects = keys.flatMap((key) => [key, unclaimedIndexKey(key)]).filter((key) => key !== undefined);
    await this.db.batch(objects.map((key) => retire({ key, since: now }, now, noRow(rowId))));
  }

  async cancel(key: string, rowId: string, now: number): Promise<boolean> {
    const unused = noRow(rowId)(3);
    const { rowsAffected } = await this.db.execute(
      `UPDATE blob_refs SET state = CASE state WHEN 'uploading' THEN 'cancelled' ELSE state END, updated_at = ?2
         WHERE key = ?1 AND state IN ('uploading', 'cancelled', 'deleting') AND ${unused.sql}`,
      [key, now, ...unused.args],
    );
    return rowsAffected > 0;
  }

  listExpiredUploads(before: number, limit: number): Promise<ExpiredUpload[]> {
    return this.holds.expired(before, limit);
  }

  async listResent(before: number, limit: number): Promise<string[]> {
    // The record was written at `updated_at`, by a delete before the link was over at `zero_since`.
    const rows = await queryAll(
      this.db,
      `SELECT key FROM blob_refs
         WHERE state = 'retired' AND ref_count = 0 AND zero_since <= ?1 AND updated_at < zero_since AND key LIKE 'assets/%'
           AND NOT ${HAS_ROW} AND ${ROWS_NAMING} = 0
         ORDER BY RANDOM() LIMIT ?2`,
      [before, limit],
    );
    return rows.map((row) => String(row.key));
  }

  async resentDeleted(keys: string[], now: number): Promise<void> {
    await this.db.execute(
      "UPDATE blob_refs SET updated_at = ?2 WHERE key IN (SELECT value FROM json_each(?1))",
      [JSON.stringify(keys), now],
    );
  }

  /**
   * The count alone decides by design (it moves with the rows). The lookups
   * are there because this step cannot be undone: a count that is wrong, or a
   * row the ledger was not told of, must cost storage, never a row its bytes.
   *
   * No row ever used the key of a reservation that is still open, so none uses
   * the index that a failed completion may have left with it. That gets a
   * record of its own, for the next sweep.
   */
  async markDeleting(keys: string[], zeroBefore: number, now: number): Promise<string[]> {
    if (keys.length === 0) return [];
    const results = await this.db.batch([
      this.holds.dropRetired(SWEEP_KEYS, sweepKeys(keys)),
      {
        sql: `INSERT INTO blob_refs (key, ref_count, state, zero_since, created_at, updated_at)
                SELECT json_extract(k.value, '$.index'), 0, 'retired', r.zero_since, ?3, ?3
                  FROM json_each(?1) k JOIN blob_refs r ON r.key = json_extract(k.value, '$.key')
                 WHERE json_extract(k.value, '$.index') IS NOT NULL
                   AND r.ref_count = 0 AND r.state IN ('uploading', 'cancelled') AND r.zero_since <= ?2 AND r.key NOT IN (${USED_AS_CLASSIC})
              ON CONFLICT(key) DO NOTHING`,
        args: [sweepKeys(keys), zeroBefore, now],
      },
      {
        sql: `UPDATE blob_refs SET state = 'deleting', updated_at = ?3
                WHERE key IN (${SWEEP_KEYS}) AND ref_count = 0 AND state <> 'deleting' AND zero_since <= ?2
                  AND NOT EXISTS (SELECT 1 FROM assets WHERE blob_key = blob_refs.key)
                  AND NOT EXISTS (SELECT 1 FROM asset_versions WHERE blob_key = blob_refs.key)
                  AND key NOT IN (${USED_AS_CLASSIC})
              RETURNING key`,
        args: [sweepKeys(keys), zeroBefore, now],
      },
      {
        sql: `DELETE FROM blob_refs
                WHERE key IN (${SWEEP_KEYS}) AND state IN ('uploading', 'cancelled', 'retired') AND zero_since <= ?2
                  AND key IN (${USED_AS_CLASSIC})`,
        args: [sweepKeys(keys), zeroBefore],
      },
      {
        sql: `UPDATE blob_refs SET ref_count = ${ROWS_NAMING}, state = 'ready', zero_since = NULL, updated_at = ?3
                WHERE key IN (${SWEEP_KEYS}) AND ref_count = 0 AND state <> 'deleting' AND zero_since <= ?2 AND ${ROWS_NAMING} > 0`,
        args: [sweepKeys(keys), zeroBefore, now],
      },
    ]);
    return results[2]!.rows.map((r) => r.key as string);
  }

  async finishDeleting(gone: string[], refused: string[], now: number): Promise<void> {
    if (gone.length + refused.length === 0) return;
    await this.db.batch([
      {
        sql: "DELETE FROM blob_refs WHERE key IN (SELECT value FROM json_each(?1)) AND state = 'deleting'",
        args: [JSON.stringify(gone)],
      },
      {
        sql: "UPDATE blob_refs SET zero_since = ?2, updated_at = ?2 WHERE key IN (SELECT value FROM json_each(?1)) AND state = 'deleting'",
        args: [JSON.stringify(refused), now],
      },
    ]);
  }

  async listSweepable(zeroBefore: number, perState: number): Promise<Sweepable[]> {
    const rows = await queryAll(
      this.db,
      SWEEP_STATES.map((state) =>
        `SELECT * FROM (SELECT key, state FROM blob_refs
            WHERE ref_count = 0 AND state = '${state}'${state === "deleting" ? "" : " AND zero_since <= ?1"}
            ORDER BY zero_since LIMIT ?2)`).join(" UNION ALL "),
      [zeroBefore, perState],
    );
    return rows.map((r) => ({ key: r.key as string, state: r.state as BlobState }));
  }

  async known(keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    // One JSON parameter, so D1's 100-parameter cap never limits a page.
    const rows = await queryAll(
      this.db,
      `WITH k AS (SELECT value AS key FROM json_each(?1))
       SELECT key FROM k WHERE EXISTS (SELECT 1 FROM blob_refs WHERE key = k.key)
                            OR EXISTS (SELECT 1 FROM assets WHERE blob_key = k.key)
                            OR EXISTS (SELECT 1 FROM asset_versions WHERE blob_key = k.key)`,
      [JSON.stringify(keys)] as SqlValue[],
    );
    return new Set(rows.map((r) => r.key as string));
  }
}

function parseBlobRef(row: Row): BlobRef {
  return {
    key: row.key as string,
    ...(row.scope != null && { scope: row.scope as string }),
    ...(row.sha256 != null && { sha256: row.sha256 as string }),
    refCount: Number(row.ref_count ?? 0),
    state: row.state as BlobState,
    ...(row.zero_since != null && { zeroSince: Number(row.zero_since) }),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
