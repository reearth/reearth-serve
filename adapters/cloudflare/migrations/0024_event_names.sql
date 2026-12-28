UPDATE events
SET type = CASE type
  WHEN 'asset.access.changed' THEN 'asset.access_changed'
  WHEN 'asset.active_version.changed' THEN 'asset.active_version_changed'
END
WHERE type IN ('asset.access.changed', 'asset.active_version.changed');

UPDATE webhook_deliveries
SET event_type = CASE event_type
  WHEN 'asset.access.changed' THEN 'asset.access_changed'
  WHEN 'asset.active_version.changed' THEN 'asset.active_version_changed'
END
WHERE event_type IN ('asset.access.changed', 'asset.active_version.changed')
  AND kind <> 'test';
