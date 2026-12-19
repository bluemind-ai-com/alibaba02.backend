CREATE TABLE IF NOT EXISTS customer_mock_orders (
  id uuid PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES operational_accounts(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  reference text NOT NULL UNIQUE,
  payment_method text NOT NULL CHECK (payment_method IN ('swish','apple','google','visa','mastercard')),
  fulfilment text NOT NULL CHECK (fulfilment IN ('dine_in','pickup')),
  lines jsonb NOT NULL,
  total_ore integer NOT NULL CHECK (total_ore > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, request_id)
);
CREATE INDEX IF NOT EXISTS customer_mock_orders_account_created_idx ON customer_mock_orders(account_id, created_at DESC);
