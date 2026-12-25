-- Migration 0020: state for scheduled upkeep (ADR-004, ADR-009)
--
--   maintenance_state   where a pass that spans several cron ticks stopped.
--                       `state` is JSON owned by the pass that `name` names.
--                       Losing a row only restarts that pass.
--   request_limits      one fixed window per key, for requests that start
--                       expensive work. A new window overwrites the old one.
--
-- New tables only, so existing rows need no change.

CREATE TABLE maintenance_state (
  name       TEXT PRIMARY KEY,
  state      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE request_limits (
  key          TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
);
CREATE INDEX idx_request_limits_window ON request_limits(window_start);
