ALTER TABLE operational_orders ADD COLUMN IF NOT EXISTS discount_ore bigint CHECK (discount_ore >= 0);
ALTER TABLE operational_orders ADD COLUMN IF NOT EXISTS tax_ore bigint CHECK (tax_ore >= 0);
ALTER TABLE operational_orders ADD COLUMN IF NOT EXISTS tax_rate_basis_points integer CHECK (tax_rate_basis_points BETWEEN 0 AND 10000);
ALTER TABLE operational_orders ADD COLUMN IF NOT EXISTS restaurant_id text NOT NULL DEFAULT 'alibaba';
ALTER TABLE operational_orders ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
ALTER TABLE operational_orders ADD COLUMN IF NOT EXISTS cancellation_reason text;
ALTER TABLE operational_orders ADD COLUMN IF NOT EXISTS cancelled_by bigint REFERENCES operational_accounts(id);
ALTER TABLE operational_orders DROP CONSTRAINT IF EXISTS operational_orders_order_source_check;
ALTER TABLE operational_orders ADD CONSTRAINT operational_orders_order_source_check
  CHECK (order_source IN ('legacy','restaurant','kassasystem','delivery'));
CREATE INDEX IF NOT EXISTS analytics_orders_created_idx ON operational_orders(restaurant_id,created_at,id);
CREATE INDEX IF NOT EXISTS analytics_orders_source_idx ON operational_orders(restaurant_id,order_source,created_at);

-- Only provider-confirmed events belong to financial reports. Existing payment status
-- rows are not backfilled: their status alone does not prove a settled transfer.
CREATE TABLE IF NOT EXISTS financial_events (
  id uuid PRIMARY KEY,
  event_key text NOT NULL UNIQUE,
  order_id uuid NOT NULL REFERENCES operational_orders(id) ON DELETE RESTRICT,
  payment_id uuid REFERENCES operational_payments(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('capture','refund')),
  status text NOT NULL CHECK (status IN ('pending','confirmed','failed')),
  amount_ore bigint NOT NULL CHECK (amount_ore > 0),
  method text NOT NULL CHECK (method IN ('card','cash','swish','apple_pay','google_pay','other','unknown')),
  reason text,
  actor_account_id bigint REFERENCES operational_accounts(id),
  product_allocations jsonb,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'confirmed') = (confirmed_at IS NOT NULL)),
  CHECK (kind = 'capture' OR payment_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS financial_events_order_idx ON financial_events(order_id,kind,confirmed_at);
CREATE INDEX IF NOT EXISTS financial_events_report_idx ON financial_events(status,kind,confirmed_at) WHERE status = 'confirmed';
CREATE INDEX IF NOT EXISTS financial_events_method_idx ON financial_events(method,status,confirmed_at);
CREATE UNIQUE INDEX IF NOT EXISTS financial_events_payment_capture_unique ON financial_events(payment_id) WHERE kind='capture' AND status='confirmed';

CREATE FUNCTION validate_financial_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  order_total bigint;
  payment_order uuid;
  captured bigint;
  refunded bigint;
BEGIN
  IF TG_OP='UPDATE' AND (OLD.status='confirmed' OR NEW.id<>OLD.id OR NEW.order_id<>OLD.order_id OR NEW.kind<>OLD.kind OR NEW.amount_ore<>OLD.amount_ore OR NEW.payment_id IS DISTINCT FROM OLD.payment_id) THEN
    RAISE EXCEPTION 'Confirmed financial events and their identity are immutable';
  END IF;
  SELECT total_ore INTO order_total FROM operational_orders WHERE id=NEW.order_id FOR UPDATE;
  IF NEW.payment_id IS NOT NULL THEN
    SELECT order_id INTO payment_order FROM operational_payments WHERE id=NEW.payment_id;
    IF payment_order IS DISTINCT FROM NEW.order_id THEN
      RAISE EXCEPTION 'Payment does not belong to order';
    END IF;
  END IF;
  IF NEW.status <> 'confirmed' THEN RETURN NEW; END IF;
  SELECT COALESCE(sum(amount_ore) FILTER (WHERE kind='capture'),0),
         COALESCE(sum(amount_ore) FILTER (WHERE kind='refund'),0)
    INTO captured,refunded FROM financial_events
    WHERE order_id=NEW.order_id AND status='confirmed' AND id<>NEW.id;
  IF NEW.kind='capture' AND captured + NEW.amount_ore > order_total THEN
    RAISE EXCEPTION 'Capture exceeds order total';
  END IF;
  IF NEW.kind='refund' AND refunded + NEW.amount_ore > captured THEN
    RAISE EXCEPTION 'Refund exceeds confirmed captures';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER financial_events_validate_insert BEFORE INSERT OR UPDATE ON financial_events
  FOR EACH ROW EXECUTE FUNCTION validate_financial_event();
CREATE FUNCTION prevent_financial_event_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Financial events are immutable'; END $$;
CREATE TRIGGER financial_events_no_delete BEFORE DELETE ON financial_events
  FOR EACH ROW EXECUTE FUNCTION prevent_financial_event_delete();
