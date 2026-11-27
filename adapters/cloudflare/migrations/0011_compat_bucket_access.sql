-- ADR-019 §3: the access a new object takes when its write names no ACL.
-- Existing buckets get 'restricted'; only an explicit create or update makes one 'public'.
ALTER TABLE compat_buckets
  ADD COLUMN default_object_access TEXT NOT NULL DEFAULT 'restricted'
  CHECK (default_object_access IN ('public', 'restricted'));
