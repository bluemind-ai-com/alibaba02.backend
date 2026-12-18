CREATE TABLE customer_complaints (
  id uuid PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES operational_accounts(id),
  order_id uuid REFERENCES operational_orders(id),
  category text NOT NULL CHECK (category IN ('order', 'food', 'delivery', 'other')),
  details text NOT NULL CHECK (length(details) BETWEEN 10 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_complaints_account_idx ON customer_complaints(account_id, created_at DESC);
