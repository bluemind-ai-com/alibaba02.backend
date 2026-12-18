CREATE TABLE IF NOT EXISTS schema_migrations (
  version integer PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE operational_accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer','staff','driver','manager')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (email = lower(email))
);
CREATE TABLE operational_sessions (
  token_hash text PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES operational_accounts(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX operational_sessions_expiry_idx ON operational_sessions(expires_at);
CREATE TABLE customer_profiles (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id bigint UNIQUE REFERENCES operational_accounts(id),
  display_name text NOT NULL,
  phone text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE employee_profiles (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id bigint NOT NULL UNIQUE REFERENCES operational_accounts(id),
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE product_categories (
  id text PRIMARY KEY,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE operational_products (
  id text PRIMARY KEY,
  category_id text NOT NULL REFERENCES product_categories(id),
  name text NOT NULL,
  price_ore bigint NOT NULL CHECK (price_ore >= 0),
  currency text NOT NULL DEFAULT 'SEK' CHECK (currency = 'SEK'),
  available boolean NOT NULL DEFAULT true
);
CREATE TABLE operational_product_options (
  id text PRIMARY KEY,
  product_id text NOT NULL REFERENCES operational_products(id),
  name text NOT NULL,
  price_ore bigint NOT NULL CHECK (price_ore >= 0),
  available boolean NOT NULL DEFAULT true
);
CREATE TABLE operational_orders (
  id uuid PRIMARY KEY,
  order_number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  customer_id bigint REFERENCES customer_profiles(id),
  status text NOT NULL CHECK (status IN ('new','preparing','ready','dispatched','delivered','completed','cancelled')),
  fulfilment text NOT NULL CHECK (fulfilment IN ('dine_in','pickup','delivery')),
  total_ore bigint NOT NULL CHECK (total_ore >= 0),
  currency text NOT NULL DEFAULT 'SEK' CHECK (currency = 'SEK'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  preparation_minutes integer CHECK (preparation_minutes BETWEEN 1 AND 240),
  preparation_ends_at timestamptz,
  prepared_at timestamptz,
  delivered_at timestamptz
);
CREATE INDEX operational_orders_customer_idx ON operational_orders(customer_id, created_at DESC);
CREATE INDEX operational_orders_status_idx ON operational_orders(status, created_at DESC);
CREATE TABLE operational_order_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES operational_orders(id) ON DELETE RESTRICT,
  product_id text REFERENCES operational_products(id),
  product_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  unit_price_ore bigint NOT NULL CHECK (unit_price_ore >= 0)
);
CREATE INDEX operational_items_order_idx ON operational_order_items(order_id);
CREATE TABLE operational_order_item_options (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id bigint NOT NULL REFERENCES operational_order_items(id) ON DELETE RESTRICT,
  option_id text REFERENCES operational_product_options(id),
  option_name text NOT NULL,
  unit_price_ore bigint NOT NULL CHECK (unit_price_ore >= 0)
);
CREATE TABLE operational_order_status_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES operational_orders(id) ON DELETE RESTRICT,
  status text NOT NULL,
  actor_account_id bigint REFERENCES operational_accounts(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operational_events_order_idx ON operational_order_status_events(order_id,id);
CREATE TABLE operational_payments (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES operational_orders(id) ON DELETE RESTRICT,
  provider text,
  provider_reference text,
  status text NOT NULL CHECK (status IN ('pending','authorized','paid','failed','refunded')),
  amount_ore bigint NOT NULL CHECK (amount_ore >= 0),
  currency text NOT NULL DEFAULT 'SEK' CHECK (currency = 'SEK'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operational_payments_order_idx ON operational_payments(order_id,created_at DESC);
CREATE TABLE operational_deliveries (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES operational_orders(id) ON DELETE RESTRICT,
  driver_account_id bigint REFERENCES operational_accounts(id),
  status text NOT NULL CHECK (status IN ('ready','picked','en_route','delivered')),
  address text NOT NULL,
  contact_phone text NOT NULL,
  instructions text,
  ready_at timestamptz,
  delivered_at timestamptz
);
CREATE INDEX operational_deliveries_driver_idx ON operational_deliveries(driver_account_id,status);
CREATE TABLE operational_order_requests (
  account_id bigint NOT NULL REFERENCES operational_accounts(id),
  request_key text NOT NULL,
  fingerprint text NOT NULL,
  order_id uuid NOT NULL UNIQUE REFERENCES operational_orders(id),
  PRIMARY KEY (account_id,request_key)
);
CREATE TABLE operational_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_account_id bigint REFERENCES operational_accounts(id),
  action text NOT NULL,
  entity_type text,
  entity_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
