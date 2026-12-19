CREATE TABLE customer_carts (
  account_id bigint PRIMARY KEY REFERENCES operational_accounts(id) ON DELETE CASCADE,
  lines jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(lines) = 'array'),
  version bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customer_cart_mutations (
  account_id bigint NOT NULL REFERENCES operational_accounts(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, request_id)
);
