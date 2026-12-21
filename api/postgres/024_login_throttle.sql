CREATE TABLE operational_login_throttle (
  account_key text PRIMARY KEY,
  failures integer NOT NULL CHECK (failures > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX operational_login_throttle_expires_idx ON operational_login_throttle(expires_at);
