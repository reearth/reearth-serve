-- ADR-007 §5. A disabled webhook ends the deliveries made until `ended_before`,
-- also when it is enabled again before the schedule has ended them all.
ALTER TABLE webhook_endpoints ADD COLUMN ended_before INTEGER;

-- How many deliveries a row stands for that were never made, because the project
-- owed too many. Such a row covers one endpoint and one hour. 0 for a real delivery.
ALTER TABLE webhook_deliveries ADD COLUMN left_out INTEGER NOT NULL DEFAULT 0;

-- Counts what a project owes.
CREATE INDEX idx_webhook_deliveries_open ON webhook_deliveries(project_id) WHERE state = 'pending';
