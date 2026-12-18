ALTER TABLE operational_accounts ADD COLUMN google_subject text UNIQUE;

CREATE TABLE operational_google_challenges (
  nonce_hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX operational_google_challenges_expiry_idx ON operational_google_challenges(expires_at);
