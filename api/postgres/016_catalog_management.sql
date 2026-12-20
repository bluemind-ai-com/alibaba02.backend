ALTER TABLE product_categories ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;
ALTER TABLE operational_products ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
ALTER TABLE operational_products ADD COLUMN IF NOT EXISTS image_url text;
ALTER TABLE operational_products ADD COLUMN IF NOT EXISTS visible boolean NOT NULL DEFAULT true;
ALTER TABLE operational_products ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;
ALTER TABLE operational_products ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE operational_product_options ADD COLUMN IF NOT EXISTS group_id text;
ALTER TABLE operational_product_options ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS operational_option_groups (
  id text PRIMARY KEY,
  product_id text NOT NULL REFERENCES operational_products(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('single','multiple')),
  required boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  UNIQUE (product_id, id)
);
ALTER TABLE operational_product_options ADD CONSTRAINT operational_options_group_fk
  FOREIGN KEY (product_id, group_id) REFERENCES operational_option_groups(product_id, id);
CREATE INDEX IF NOT EXISTS operational_products_category_order_idx ON operational_products(category_id,sort_order,id);
CREATE INDEX IF NOT EXISTS operational_options_group_idx ON operational_product_options(group_id,sort_order,id);

CREATE TABLE IF NOT EXISTS catalog_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_account_id bigint NOT NULL REFERENCES operational_accounts(id),
  entity_type text NOT NULL CHECK (entity_type IN ('category','product','option_group','option','offer')),
  entity_id text NOT NULL,
  action text NOT NULL,
  before_data jsonb,
  after_data jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS catalog_audit_entity_idx ON catalog_audit(entity_type,entity_id,created_at DESC);

CREATE TABLE IF NOT EXISTS catalog_offers (
  id text PRIMARY KEY,
  title text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  active boolean NOT NULL DEFAULT false,
  discount_type text NOT NULL CHECK (discount_type IN ('fixed_ore','percent')),
  discount_value integer NOT NULL CHECK (discount_value > 0),
  created_by bigint NOT NULL REFERENCES operational_accounts(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE TABLE IF NOT EXISTS catalog_offer_products (
  offer_id text NOT NULL REFERENCES catalog_offers(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES operational_products(id) ON DELETE CASCADE,
  PRIMARY KEY (offer_id, product_id)
);
