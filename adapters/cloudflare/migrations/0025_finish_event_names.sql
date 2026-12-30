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
WHERE event_type IN ('asset.access.changed', 'asset.active_version.changed');

UPDATE webhook_endpoints
SET events = (
  WITH mapped AS (
    SELECT key, value, CASE
      WHEN value IN ('asset.access.changed', 'asset.access.*') THEN 'asset.access_changed'
      WHEN value IN ('asset.active_version.changed', 'asset.active_version.*') THEN 'asset.active_version_changed'
      ELSE value END AS name
    FROM json_each(webhook_endpoints.events)
  ), positions AS (
    SELECT key, name, min(key) OVER same_name AS first_key,
           max(name <> value) OVER same_name AS renamed
    FROM mapped WINDOW same_name AS (PARTITION BY name)
  )
  SELECT json_group_array(name) FROM (
    SELECT name FROM positions WHERE NOT renamed OR key = first_key ORDER BY key
  )
)
WHERE EXISTS (
  SELECT 1 FROM json_each(webhook_endpoints.events)
  WHERE value IN ('asset.access.changed', 'asset.active_version.changed', 'asset.access.*', 'asset.active_version.*')
);
