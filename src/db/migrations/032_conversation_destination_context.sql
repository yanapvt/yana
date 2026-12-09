-- Temporary conversational context belongs to the existing checkpoint, not
-- to traveller profile memory. The existing conversation revision and event
-- identity protect updates and reset clears this value.
ALTER TABLE journey_event_checkpoints
  ADD COLUMN IF NOT EXISTS conversation_destination_context JSONB;
