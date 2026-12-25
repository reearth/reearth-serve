-- ADR-007. `seq` is the commit order, so a reader that follows the log by
-- `seq` never misses a row that committed late with an earlier timestamp.
-- AUTOINCREMENT, because a plain rowid is reused once the newest rows are gone.
CREATE TABLE events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  id             TEXT NOT NULL UNIQUE,
  type           TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  project_id     TEXT NOT NULL,
  asset_id       TEXT,
  timestamp      INTEGER NOT NULL,
  actor_type     TEXT NOT NULL CHECK (actor_type IN ('user', 'service', 'system')),
  actor_id       TEXT,
  data           TEXT NOT NULL
);
-- `type` and `timestamp` are here so a filtered page skips rows without reading them.
CREATE INDEX idx_events_project ON events(project_id, seq, type, timestamp);
CREATE INDEX idx_events_asset ON events(asset_id, seq) WHERE asset_id IS NOT NULL;
CREATE INDEX idx_events_time ON events(timestamp);

-- The only place that says which user an actor ID belongs to. Deleting a row
-- is how a person is erased from the log.
CREATE TABLE event_actors (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  UNIQUE (project_id, user_id)
);
CREATE INDEX idx_event_actors_user ON event_actors(user_id);
CREATE INDEX idx_event_actors_used ON event_actors(last_used_at);

-- One row per UTC day of events, `day` as YYYY-MM-DD.
CREATE TABLE event_exports (
  day             TEXT PRIMARY KEY,
  state           TEXT NOT NULL CHECK (state IN ('pending', 'running', 'confirmed', 'done')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_token     TEXT,
  lease_until     INTEGER,
  last_error      TEXT,
  updated_at      INTEGER NOT NULL
);

-- `name` = 'lease' serialises the scheduled job. Every other row is one kind of
-- warehouse task: a lease while it runs, when it is next due, and when it last
-- succeeded.
CREATE TABLE event_tasks (
  name            TEXT PRIMARY KEY,
  lease_token     TEXT,
  lease_until     INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_success_at INTEGER
);
