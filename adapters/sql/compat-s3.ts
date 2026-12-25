import type { AccessKey, AccessKeyStore, SealedSecret } from "../../core/compat/access-key";
import type { KeyId } from "../../core/auth/key-ring";
import type { BucketName, CredentialId, UploadId } from "../../core/compat/model";
import type { PartLimits, PartWrite, Sealed, UploadPart, UploadPartStore } from "../../core/compat/parts";
import type { Row, SqlClient } from "../../core/sql/port";
import { isServiceRole } from "../../core/auth/types";
import { queryAll, queryFirst, toBytes } from "./helpers";
import type { UploadHolds } from "./upload-holds";

const KEY_COLUMNS = "access_key_id, project_id, bucket, role, secret, key_ring_id, label, created_by, created_at, revoked_at";
const PART_COLUMNS = "upload_id, part_number, staged_key, size, md5, checksum, restricted_source, uploaded_at";

export class SqlAccessKeyStore implements AccessKeyStore {
  constructor(private db: SqlClient) {}

  async find(id: CredentialId): Promise<AccessKey | null> {
    const row = await queryFirst(this.db, `SELECT ${KEY_COLUMNS} FROM compat_access_keys WHERE access_key_id = ?1`, [id]);
    return row ? parseAccessKey(row) : null;
  }

  async insert(k: AccessKey): Promise<boolean> {
    const result = await this.db.execute(
      `INSERT INTO compat_access_keys (${KEY_COLUMNS}) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
         WHERE EXISTS (SELECT 1 FROM compat_buckets WHERE name = ?3 AND project_id = ?2)`,
      [k.id, k.projectId, k.bucket, k.role, k.secret.bytes, k.secret.keyRingId, k.label, k.createdBy, k.createdAt, k.revokedAt],
    );
    return result.rowsAffected > 0;
  }

  async list(projectId: string): Promise<AccessKey[]> {
    const rows = await queryAll(
      this.db,
      `SELECT ${KEY_COLUMNS} FROM compat_access_keys WHERE project_id = ?1 ORDER BY created_at ASC, access_key_id ASC`,
      [projectId],
    );
    return rows.map(parseAccessKey);
  }

  async revoke(projectId: string, id: CredentialId, at: number): Promise<boolean> {
    const result = await this.db.execute(
      "UPDATE compat_access_keys SET revoked_at = COALESCE(revoked_at, ?3) WHERE access_key_id = ?2 AND project_id = ?1",
      [projectId, id, at],
    );
    return result.rowsAffected > 0;
  }

  async sealedUnderOther(active: KeyId, after: string, limit: number): Promise<AccessKey[]> {
    const rows = await queryAll(
      this.db,
      `SELECT ${KEY_COLUMNS} FROM compat_access_keys WHERE key_ring_id <> ?1 AND revoked_at IS NULL AND access_key_id > ?2
        ORDER BY access_key_id LIMIT ?3`,
      [active, after, limit],
    );
    return rows.map(parseAccessKey);
  }

  async reseal(id: CredentialId, from: KeyId, secret: SealedSecret): Promise<boolean> {
    const result = await this.db.execute(
      "UPDATE compat_access_keys SET secret = ?3, key_ring_id = ?4 WHERE access_key_id = ?1 AND key_ring_id = ?2",
      [id, from, secret.bytes, secret.keyRingId],
    );
    return result.rowsAffected > 0;
  }
}

const SESSION_OPEN = "json_extract(phase, '$.state') = 'open'";

export class SqlUploadPartStore implements UploadPartStore {
  constructor(private db: SqlClient, private encodePhase: (phase: Sealed) => string, private holds: UploadHolds) {}

  async put(id: UploadId, part: UploadPart, now: number, atMost: PartLimits): Promise<PartWrite> {
    const [before, stored, session] = await this.holds.batch([
      { sql: "SELECT staged_key FROM compat_upload_parts WHERE upload_id = ?1 AND part_number = ?2", args: [id, part.partNumber] },
      {
        sql: `INSERT INTO compat_upload_parts (${PART_COLUMNS}) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
                WHERE EXISTS (SELECT 1 FROM compat_uploads WHERE id = ?1 AND protocol = 's3' AND expires_at > ?9 AND ${SESSION_OPEN})
                  AND (SELECT COUNT(*) < ?10 AND COALESCE(SUM(size), 0) + ?4 <= ?11
                         FROM compat_upload_parts WHERE upload_id = ?1 AND part_number <> ?2)
              ON CONFLICT (upload_id, part_number) DO UPDATE SET
                staged_key = excluded.staged_key, size = excluded.size, md5 = excluded.md5, checksum = excluded.checksum,
                restricted_source = excluded.restricted_source, uploaded_at = excluded.uploaded_at
              RETURNING part_number`,
        args: [
          id, part.partNumber, part.stagedKey, part.size, part.md5, part.checksum && JSON.stringify(part.checksum),
          part.restrictedSource ? 1 : 0, part.uploadedAt, now, atMost.parts, atMost.bytes,
        ],
      },
      {
        sql: `SELECT (SELECT COUNT(*) FROM compat_upload_parts WHERE upload_id = ?1 AND part_number <> ?3) AS others
                FROM compat_uploads WHERE id = ?1 AND protocol = 's3' AND expires_at > ?2 AND ${SESSION_OPEN}`,
        args: [id, now, part.partNumber],
      },
    ], id, async () => {
      const [applied] = await queryAll(this.db, "SELECT 1 FROM compat_upload_parts WHERE upload_id = ?1 AND staged_key = ?2", [id, part.stagedKey]);
      return applied ? null : await this.bytesBeside(id, part.partNumber) + part.size;
    });
    if (stored.rows.length > 0) return { kind: "stored", replaced: (before.rows[0]?.staged_key as string | undefined) ?? null };
    const [open] = session.rows;
    if (!open) return { kind: "closed" };
    return { kind: Number(open.others) >= atMost.parts ? "full" : "too_large" };
  }

  async bytesBeside(id: UploadId, partNumber: number): Promise<number> {
    const row = await queryFirst(
      this.db, "SELECT COALESCE(SUM(size), 0) AS bytes FROM compat_upload_parts WHERE upload_id = ?1 AND part_number <> ?2", [id, partNumber],
    );
    return Number(row?.bytes ?? 0);
  }

  async list(id: UploadId, after: number, limit: number): Promise<UploadPart[]> {
    const rows = await queryAll(
      this.db,
      `SELECT ${PART_COLUMNS} FROM compat_upload_parts WHERE upload_id = ?1 AND part_number > ?2 ORDER BY part_number ASC LIMIT ?3`,
      [id, after, limit],
    );
    return rows.map(parsePart);
  }

  async seal(id: UploadId, revision: number, phase: Sealed, stagedKeys: string[]): Promise<boolean> {
    const keys = JSON.stringify(stagedKeys);
    const [sealed] = await this.db.batch([
      {
        sql: `UPDATE compat_uploads SET phase = ?3, revision = ?2 + 1
               WHERE id = ?1 AND revision = ?2 AND ${SESSION_OPEN}
                 AND (SELECT COUNT(*) FROM compat_upload_parts
                       WHERE upload_id = ?1 AND staged_key IN (SELECT value FROM json_each(?4))) = ?5`,
        args: [id, revision, this.encodePhase(phase), keys, stagedKeys.length],
      },
      {
        sql: `DELETE FROM compat_upload_parts
               WHERE upload_id = ?1 AND staged_key NOT IN (SELECT value FROM json_each(?2))
                 AND EXISTS (SELECT 1 FROM compat_uploads WHERE id = ?1 AND json_extract(phase, '$.owner.token') = ?3)`,
        args: [id, keys, phase.owner.token],
      },
    ]);
    return sealed.rowsAffected > 0;
  }
}

function parseAccessKey(row: Row): AccessKey {
  const role = String(row.role);
  if (!isServiceRole(role)) throw new Error(`access key ${String(row.access_key_id)} has role ${role}`);
  return {
    id: row.access_key_id as CredentialId,
    projectId: row.project_id as string,
    bucket: row.bucket as BucketName,
    role,
    secret: { keyRingId: row.key_ring_id as KeyId, bytes: toBytes(row.secret) },
    label: (row.label as string | null) ?? null,
    createdBy: row.created_by as string,
    createdAt: row.created_at as number,
    revokedAt: (row.revoked_at as number | null) ?? null,
  };
}

function parsePart(row: Row): UploadPart {
  return {
    partNumber: row.part_number as number,
    stagedKey: row.staged_key as string,
    size: row.size as number,
    md5: toBytes(row.md5),
    checksum: row.checksum === null ? null : JSON.parse(row.checksum as string),
    restrictedSource: row.restricted_source === 1,
    uploadedAt: row.uploaded_at as number,
  };
}
