-- A receipt claim is a bounded processing lease.  The token fences a worker
-- whose lease expires before it attempts to finalize the event.
ALTER TABLE journey_inbound_events
  ADD COLUMN IF NOT EXISTS processing_claim_id UUID,
  ADD COLUMN IF NOT EXISTS processing_lease_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS journey_inbound_events_claim_expiry_idx
  ON journey_inbound_events(processing_lease_until)
  WHERE processing_status IN ('received', 'retryable');
