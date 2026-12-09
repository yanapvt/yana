-- A conversation may need a clarification before its first business event is
-- accepted. Keep continuation in the existing checkpoint row while allowing
-- the accepted-event reference to be absent for that initial state.
ALTER TABLE journey_event_checkpoints
  ALTER COLUMN event_id DROP NOT NULL,
  ALTER COLUMN source_event_id DROP NOT NULL,
  ALTER COLUMN idempotency_key DROP NOT NULL,
  ALTER COLUMN correlation_id DROP NOT NULL,
  ALTER COLUMN channel DROP NOT NULL,
  ALTER COLUMN event_type DROP NOT NULL,
  ALTER COLUMN session_id DROP NOT NULL,
  ALTER COLUMN occurred_at DROP NOT NULL,
  ALTER COLUMN received_at DROP NOT NULL,
  ALTER COLUMN accepted_at DROP NOT NULL;

ALTER TABLE journey_event_checkpoints
  ADD CONSTRAINT journey_checkpoint_acceptance_consistency CHECK (
    (event_id IS NULL AND source_event_id IS NULL AND idempotency_key IS NULL AND accepted_at IS NULL)
    OR (event_id IS NOT NULL AND source_event_id IS NOT NULL AND idempotency_key IS NOT NULL AND accepted_at IS NOT NULL)
  );
