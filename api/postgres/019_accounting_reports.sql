CREATE TABLE restaurant_reporting_settings (
  restaurant_id text PRIMARY KEY,
  weekly_hours jsonb NOT NULL,
  closed_dates date[] NOT NULL DEFAULT '{}',
  recipients text[] NOT NULL,
  reporting_started_on date NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by bigint REFERENCES operational_accounts(id)
);
INSERT INTO restaurant_reporting_settings(restaurant_id,weekly_hours,recipients,reporting_started_on)
VALUES ('alibaba',
  '{"1":{"open":"09:00","close":"23:00"},"2":{"open":"09:00","close":"23:00"},"3":{"open":"09:00","close":"23:00"},"4":{"open":"09:00","close":"23:00"},"5":{"open":"09:00","close":"23:00"},"6":{"open":"09:00","close":"23:00"},"7":{"open":"09:00","close":"23:00"}}'::jsonb,
  ARRAY['Blodan17@gmail.com','nm.underlag@gmail.com'],
  (now() AT TIME ZONE 'Europe/Stockholm')::date);

CREATE TABLE accounting_reports (
  id uuid PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurant_reporting_settings(restaurant_id),
  report_type text NOT NULL CHECK (report_type IN ('daily','monthly','custom')),
  period_key text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL CHECK (period_end > period_start),
  status text NOT NULL CHECK (status IN ('pending','generating','ready','failed')),
  pdf_data bytea,
  storage_path text,
  generated_at timestamptz,
  email_status text NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending','sending','sent','failed','disabled')),
  recipients text[] NOT NULL,
  sent_at timestamptz,
  email_provider_id text,
  send_attempts integer NOT NULL DEFAULT 0,
  last_error text,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (restaurant_id,report_type,period_key,version),
  CHECK (status <> 'ready' OR (pdf_data IS NOT NULL AND generated_at IS NOT NULL))
);
CREATE INDEX accounting_reports_period_idx ON accounting_reports(restaurant_id,report_type,period_start DESC);
CREATE INDEX accounting_reports_retry_idx ON accounting_reports(status,email_status,lease_until);

CREATE TABLE accounting_report_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id uuid REFERENCES accounting_reports(id),
  actor_account_id bigint REFERENCES operational_accounts(id),
  action text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX accounting_report_audit_report_idx ON accounting_report_audit(report_id,created_at DESC);
