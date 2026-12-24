-- Migration 0013: the content-addressed blob layer (ADR-017 §3, §5)
--
-- An upload that declares its SHA-256 is stored at
-- `blobs/{scope}/{sha256}/{random}` instead of under the asset's own prefix.
-- Readers must not guess which, so each row records it:
--
--   assets.blob_key / asset_versions.blob_key
--     The storage key of the row's original bytes when they live in the blob
--     layer. NULL means the classic layout: `assets/{assetId}/{filename}` for
--     an asset row, `assets/{assetId}/v/{versionId}/{filename}` for a version.
--     core/blob/model.ts (`originalKey`) is the one reader.
--
--   assets.store_etag
--     The entity tag the store gave a presigned upload. The row may be moved
--     to a blob with the same bytes later, and the blob's tag can differ (a
--     multipart upload's tag is not the MD5 of its bytes), so responses keep
--     this one. NULL for a direct upload, whose tag does not depend on the
--     copy that serves it.
--
-- `blob_refs` is the ledger of stored originals: one row per blob, and one per
-- classic original that an upload may still write or that is waiting to be
-- deleted. A key is recorded before anyone can write the object. Two copies of
-- the same content are two rows.
--
--   key         the object key
--   scope       of a blob: workspace ID, 'p_' || project ID for a project with
--               no workspace, '_demo_' || session ID for demo uploads. NULL for
--               a classic original
--   sha256      of a blob. NULL for a classic original, so that a lookup by
--               content never returns one
--   ref_count   asset and version rows whose `blob_key` is `key`
--   state       'uploading'  reserved by one upload, not used by a row
--               'ready'      a blob whose bytes are stored and hash confirmed
--               'retired'    no row uses the object or can come to use it
--               'deleting'   a sweep is removing the object; no row can use it any more
--   zero_since  since when nothing references the row; NULL while something
--               does. The cleanup cron deletes the object a grace period later.
--               In the future while an upload URL for the key is still valid
--
-- A write that may not use the bytes it names inserts a NULL `state`, which
-- the NOT NULL constraint refuses, and with it the whole batch.
--
-- Storage usage (ADR-004) is not derived from this table: it stays per asset
-- and per version row, as if every row held its own copy.

ALTER TABLE assets ADD COLUMN blob_key TEXT;
ALTER TABLE assets ADD COLUMN store_etag TEXT;
ALTER TABLE asset_versions ADD COLUMN blob_key TEXT;

CREATE INDEX idx_assets_blob_key ON assets(blob_key) WHERE blob_key IS NOT NULL;
CREATE INDEX idx_versions_blob_key ON asset_versions(blob_key) WHERE blob_key IS NOT NULL;

CREATE TABLE blob_refs (
  key        TEXT PRIMARY KEY,
  scope      TEXT,
  sha256     TEXT,
  ref_count  INTEGER NOT NULL DEFAULT 0,
  state      TEXT NOT NULL,
  zero_since INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Content is looked up by scope and hash, never by key.
CREATE INDEX idx_blob_refs_content ON blob_refs(scope, sha256) WHERE state = 'ready';
-- The cleanup cron's scans: unreferenced objects of each state, oldest first.
CREATE INDEX idx_blob_refs_zero ON blob_refs(state, zero_since) WHERE ref_count = 0;
