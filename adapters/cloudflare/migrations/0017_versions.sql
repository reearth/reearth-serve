-- Migration 0017: version uploads through a session, and the original upload
-- as version 0 (ADR-005)

-- Versions whose hash is still to be verified: the cron looks for those that
-- no job is verifying.
CREATE INDEX idx_asset_versions_pending ON asset_versions(created_at) WHERE integrity = 'pending';

-- An asset's first upload has no row in `asset_versions`. It is version 0
-- through an ID on the asset's own row, which already holds every other fact
-- about it. A row without the ID behaves as before, and older releases ignore
-- these columns, so nothing changes until ORIGINAL_VERSIONS is turned on.
--
--   original_version_id  the version ID of the original; NULL until one is given
--   original_user_meta   version 0's own user metadata; `user_meta` is the asset's
--   original_deleted_at  set when version 0 was deleted. Its bytes are gone, and
--                        the row's `size` and `blob_key` are cleared with it, so
--                        deleting the asset later subtracts and releases nothing
--                        twice
--   version_mark         the highest version number a deleted version had, so that
--                        no number is given out twice

ALTER TABLE assets ADD COLUMN original_version_id TEXT;
ALTER TABLE assets ADD COLUMN original_user_meta TEXT;
ALTER TABLE assets ADD COLUMN original_deleted_at INTEGER;
ALTER TABLE assets ADD COLUMN version_mark INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX idx_assets_original_version ON assets(original_version_id)
  WHERE original_version_id IS NOT NULL;
-- The rows the cron still has to give an ID.
CREATE INDEX idx_assets_no_original_version ON assets(created_at)
  WHERE original_version_id IS NULL;

-- `previews` was turned on by owners who could not have meant the original.
-- This is set when they turn previews on again.
ALTER TABLE site_hosts ADD COLUMN previews_original INTEGER NOT NULL DEFAULT 0;
