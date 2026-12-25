CREATE TABLE compat_access_keys (
  access_key_id  TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  bucket         TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  secret         BLOB NOT NULL,
  key_ring_id    TEXT NOT NULL,
  label          TEXT,
  created_by     TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  revoked_at     INTEGER
);

CREATE INDEX idx_compat_access_keys_project ON compat_access_keys(project_id);
CREATE INDEX idx_compat_access_keys_bucket ON compat_access_keys(bucket);
CREATE INDEX idx_compat_access_keys_ring ON compat_access_keys(key_ring_id);

ALTER TABLE compat_uploads
  ADD COLUMN protocol TEXT NOT NULL DEFAULT 'gcs'
  CHECK (protocol IN ('gcs', 's3'));

CREATE TABLE compat_upload_parts (
  upload_id          TEXT NOT NULL,
  part_number        INTEGER NOT NULL,
  staged_key         TEXT NOT NULL,
  size               INTEGER NOT NULL,
  md5                BLOB NOT NULL,
  checksum           TEXT,
  restricted_source  INTEGER NOT NULL,
  uploaded_at        INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);
