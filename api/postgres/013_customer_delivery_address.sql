CREATE TABLE customer_delivery_addresses (
  account_id bigint PRIMARY KEY REFERENCES operational_accounts(id) ON DELETE CASCADE,
  street text NOT NULL,
  postal_code text NOT NULL,
  city text NOT NULL,
  apartment text NOT NULL DEFAULT '',
  floor text NOT NULL DEFAULT '',
  location_type text NOT NULL CHECK (location_type IN ('apartment','house','workplace','other')),
  handoff text NOT NULL CHECK (handoff IN ('customer','door')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
