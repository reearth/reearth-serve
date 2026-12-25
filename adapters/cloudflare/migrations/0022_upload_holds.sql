-- ADR-004, Quotas. What an unfinished upload holds of the room under a quota.
-- `upload` is the ID in compat_uploads. A row whose upload has ended counts for
-- nothing, so ending an upload needs no write here. Rows are written only while
-- a quota is set.
CREATE TABLE upload_holds (
  scope   TEXT NOT NULL,
  upload  TEXT NOT NULL,
  bytes   INTEGER NOT NULL,
  PRIMARY KEY (scope, upload)
);

CREATE INDEX idx_upload_holds_upload ON upload_holds(upload);

-- Tells which uploads are unfinished without reading their phase, which can be large.
CREATE INDEX idx_compat_uploads_unfinished ON compat_uploads(id)
  WHERE json_extract(phase, '$.state') IN ('open', 'committing');
