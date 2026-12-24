-- ADR-007. `last_claimed_at` is when a sender last took one of its deliveries,
-- so senders serve endpoints in turn. `slow_at` is when an attempt last took long.
-- `secret` and `previous_secret` hold AES-GCM ciphertext; the key is
-- a deployment secret and is never in the database.
CREATE TABLE webhook_endpoints (
  id                    TEXT PRIMARY KEY,
  project_id            TEXT NOT NULL,
  url                   TEXT NOT NULL,
  description           TEXT,
  events                TEXT NOT NULL,
  enabled               INTEGER NOT NULL DEFAULT 1,
  disabled_reason       TEXT CHECK (disabled_reason IN ('manual', 'failures', 'gone')),
  secret                TEXT NOT NULL,
  previous_secret       TEXT,
  previous_secret_until INTEGER,
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  failing_since         INTEGER,
  last_claimed_at       INTEGER,
  slow_at               INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);
CREATE INDEX idx_webhook_endpoints_project ON webhook_endpoints(project_id);

-- One row covers every attempt of one delivery. It is the record of what is
-- owed; a queue message only says "look now".
CREATE TABLE webhook_deliveries (
  id              TEXT PRIMARY KEY,
  endpoint_id     TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  event_id        TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('event', 'replay', 'test')),
  replay          INTEGER NOT NULL DEFAULT 0,
  state           TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'succeeded', 'dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_token     TEXT,
  lease_until     INTEGER,
  http_status     INTEGER,
  error           TEXT,
  duration_ms     INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (event_id, endpoint_id, replay)
);
CREATE INDEX idx_webhook_deliveries_endpoint ON webhook_deliveries(endpoint_id, created_at, id);
CREATE INDEX idx_webhook_deliveries_due ON webhook_deliveries(endpoint_id, next_attempt_at, id) WHERE state = 'pending';
CREATE INDEX idx_webhook_deliveries_sending ON webhook_deliveries(endpoint_id, lease_until) WHERE state = 'sending';
CREATE INDEX idx_webhook_deliveries_owed ON webhook_deliveries(created_at) WHERE state = 'pending';
CREATE INDEX idx_webhook_deliveries_created ON webhook_deliveries(created_at);
CREATE INDEX idx_webhook_deliveries_manual ON webhook_deliveries(project_id, created_at) WHERE kind <> 'event';
