ALTER TABLE compat_buckets
  ADD COLUMN default_object_access TEXT NOT NULL DEFAULT 'restricted'
  CHECK (default_object_access IN ('public', 'restricted'));
