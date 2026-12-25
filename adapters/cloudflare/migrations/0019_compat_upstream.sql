CREATE TABLE compat_tombstones (
  bucket      TEXT NOT NULL,
  key         TEXT NOT NULL,
  scope       TEXT NOT NULL CHECK (scope IN ('object', 'folder')),
  deleted_at  INTEGER NOT NULL,
  PRIMARY KEY (bucket, key, scope)
);

CREATE TABLE compat_imports (
  bucket       TEXT NOT NULL,
  key          TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'skipped', 'failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  error_code   TEXT,
  asset_id     TEXT,
  abandoned_id TEXT,
  verified_by  TEXT CHECK (verified_by IN ('md5', 'crc32c', 'size')),
  next_at      INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (bucket, key)
);

CREATE INDEX idx_compat_imports_due ON compat_imports(bucket, state, next_at);

ALTER TABLE compat_buckets ADD COLUMN import_turn INTEGER NOT NULL DEFAULT 0;

CREATE TABLE compat_notices (
  object_ref  TEXT PRIMARY KEY,
  asset_id    TEXT NOT NULL,
  bucket      TEXT NOT NULL,
  key         TEXT NOT NULL,
  message_id  TEXT NOT NULL UNIQUE,
  state       TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'dropped', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  outcome     TEXT CHECK (outcome IN ('done', 'failed')),
  error_code  TEXT,
  next_at     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX idx_compat_notices_due ON compat_notices(state, next_at);
CREATE INDEX idx_compat_notices_asset ON compat_notices(asset_id);
