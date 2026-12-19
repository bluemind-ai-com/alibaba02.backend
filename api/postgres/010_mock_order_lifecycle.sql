ALTER TABLE customer_mock_orders DROP CONSTRAINT customer_mock_orders_fulfilment_check;
ALTER TABLE customer_mock_orders ADD CONSTRAINT customer_mock_orders_fulfilment_check CHECK (fulfilment IN ('dine_in','pickup','delivery'));
ALTER TABLE customer_mock_orders ADD COLUMN status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','preparing','ready'));
ALTER TABLE customer_mock_orders ADD COLUMN delivery jsonb;
ALTER TABLE customer_mock_orders ADD COLUMN accepted_at timestamptz;
ALTER TABLE customer_mock_orders ADD COLUMN preparation_minutes integer CHECK (preparation_minutes BETWEEN 1 AND 1440);
ALTER TABLE customer_mock_orders ADD COLUMN preparation_ends_at timestamptz;
ALTER TABLE customer_mock_orders ADD COLUMN ready_at timestamptz;
CREATE TABLE customer_mock_order_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES customer_mock_orders(id) ON DELETE CASCADE,
  actor_account_id bigint NOT NULL REFERENCES operational_accounts(id),
  status text NOT NULL CHECK (status IN ('new','preparing','ready')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_mock_orders_status_created_idx ON customer_mock_orders(status, created_at DESC);
