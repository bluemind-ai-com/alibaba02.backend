ALTER TABLE operational_sessions ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE operational_sessions ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE operational_sessions ADD COLUMN refresh_hash text UNIQUE;
ALTER TABLE operational_sessions ADD COLUMN previous_refresh_hash text UNIQUE;
ALTER TABLE operational_sessions ADD COLUMN previous_refresh_at timestamptz;
ALTER TABLE operational_sessions ADD COLUMN refresh_expires_at timestamptz;
CREATE UNIQUE INDEX operational_sessions_id_idx ON operational_sessions(id);
CREATE INDEX operational_sessions_refresh_expiry_idx ON operational_sessions(refresh_expires_at) WHERE refresh_hash IS NOT NULL;
