-- Existing audit rows were inserted only by the accepted-event path. Preserve
-- that meaning when introducing separate receipt and outcome states.
ALTER TABLE journey_inbound_events
  ADD COLUMN IF NOT EXISTS processing_status TEXT NOT NULL DEFAULT 'accepted';

ALTER TABLE journey_inbound_events
  ADD CONSTRAINT journey_inbound_events_processing_status_check
  CHECK (processing_status IN ('received', 'accepted', 'rejected', 'clarification', 'retryable'));
