-- Short-lived, cross-instance website actions for asking about a displayed
-- discovery result. The opaque bearer token is stored only as a SHA-256 hash.
-- User identity references the existing user row; no second identity store.
CREATE TABLE IF NOT EXISTS website_result_action_tokens (
  token_hash CHAR(64) PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  form_type TEXT NOT NULL CHECK (form_type IN ('hotel','restaurant','excursion','logistics')),
  conversation_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_revision INTEGER NOT NULL CHECK (workflow_revision >= 0),
  result_id TEXT NOT NULL,
  result_place_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action = 'ask_about_result'),
  csrf_hashes TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS website_result_action_tokens_expiry_idx
  ON website_result_action_tokens(expires_at);
