-- Foundation only. No live receipt writer is enabled until legal, VAT and certified-control data are approved.
CREATE SEQUENCE IF NOT EXISTS receipt_number_seq;
CREATE TABLE IF NOT EXISTS receipt_merchant_settings (
  restaurant_id text PRIMARY KEY,
  legal_name text,
  organisation_number text,
  sales_address text,
  control_system_serial text,
  control_system_verified_at timestamptz,
  live_issuance_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (live_issuance_enabled = false OR
    (legal_name IS NOT NULL AND organisation_number IS NOT NULL AND sales_address IS NOT NULL
     AND control_system_serial IS NOT NULL AND control_system_verified_at IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS receipts (
  id uuid PRIMARY KEY,
  restaurant_id text NOT NULL,
  receipt_number bigint NOT NULL UNIQUE DEFAULT nextval('receipt_number_seq'),
  kind text NOT NULL CHECK (kind IN ('sale','return')),
  order_id uuid NOT NULL REFERENCES operational_orders(id) ON DELETE RESTRICT,
  payment_id uuid REFERENCES operational_payments(id) ON DELETE RESTRICT,
  financial_event_id uuid NOT NULL UNIQUE REFERENCES financial_events(id) ON DELETE RESTRICT,
  original_receipt_id uuid REFERENCES receipts(id) ON DELETE RESTRICT,
  issued_at timestamptz NOT NULL DEFAULT now(),
  register_id text NOT NULL,
  legal_name text NOT NULL,
  organisation_number text NOT NULL,
  sales_address text NOT NULL,
  control_system_serial text NOT NULL,
  control_reference text NOT NULL,
  payment_method text NOT NULL,
  currency text NOT NULL DEFAULT 'SEK' CHECK (currency='SEK'),
  total_ore bigint NOT NULL CHECK (total_ore >= 0),
  discount_ore bigint NOT NULL CHECK (discount_ore >= 0),
  vat_ore bigint NOT NULL CHECK (vat_ore >= 0),
  vat_breakdown jsonb NOT NULL,
  pdf_data bytea NOT NULL,
  CHECK ((kind='sale' AND original_receipt_id IS NULL) OR (kind='return' AND original_receipt_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS receipts_restaurant_issued_idx ON receipts(restaurant_id,issued_at DESC);
CREATE INDEX IF NOT EXISTS receipts_order_idx ON receipts(order_id);
CREATE TABLE IF NOT EXISTS receipt_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt_id uuid NOT NULL REFERENCES receipts(id) ON DELETE RESTRICT,
  product_id text,
  name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_ore bigint NOT NULL CHECK (unit_price_ore >= 0),
  discount_ore bigint NOT NULL CHECK (discount_ore >= 0),
  payable_ore bigint NOT NULL CHECK (payable_ore >= 0),
  vat_basis_points integer NOT NULL CHECK (vat_basis_points IN (600,1200,2500)),
  vat_ore bigint NOT NULL CHECK (vat_ore >= 0)
);
CREATE TABLE IF NOT EXISTS receipt_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt_id uuid REFERENCES receipts(id) ON DELETE RESTRICT,
  actor_account_id bigint REFERENCES operational_accounts(id),
  action text NOT NULL CHECK (action IN ('issued','viewed','downloaded','print_requested','print_succeeded','print_failed','copy_requested','email_requested','email_accepted','email_failed')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS receipt_audit_receipt_idx ON receipt_audit(receipt_id,occurred_at);
CREATE FUNCTION prevent_receipt_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Final receipts and lines are immutable'; END $$;
CREATE TRIGGER receipts_immutable BEFORE UPDATE OR DELETE ON receipts FOR EACH ROW EXECUTE FUNCTION prevent_receipt_change();
CREATE TRIGGER receipt_items_immutable BEFORE UPDATE OR DELETE ON receipt_items FOR EACH ROW EXECUTE FUNCTION prevent_receipt_change();
