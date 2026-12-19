CREATE SEQUENCE shared_order_number_seq AS bigint START WITH 1;

ALTER TABLE operational_orders ALTER COLUMN order_number DROP IDENTITY;
ALTER TABLE operational_orders ALTER COLUMN order_number SET DEFAULT nextval('shared_order_number_seq');
ALTER SEQUENCE shared_order_number_seq OWNED BY operational_orders.order_number;
ALTER TABLE operational_orders ADD COLUMN order_source text NOT NULL DEFAULT 'legacy'
  CHECK (order_source IN ('legacy', 'restaurant', 'kassasystem'));

ALTER TABLE customer_mock_orders ADD COLUMN order_number bigint UNIQUE;
ALTER TABLE customer_mock_orders ADD COLUMN order_source text NOT NULL DEFAULT 'restaurant'
  CHECK (order_source = 'restaurant');

WITH numbered AS (
  SELECT id, row_number() OVER (ORDER BY created_at, id) AS position
  FROM customer_mock_orders
), starting AS (
  SELECT COALESCE(max(order_number), 0) AS first_number FROM operational_orders
)
UPDATE customer_mock_orders AS orders
SET order_number = starting.first_number + numbered.position
FROM numbered CROSS JOIN starting
WHERE orders.id = numbered.id;

SELECT setval('shared_order_number_seq', GREATEST(
  COALESCE((SELECT max(order_number) FROM operational_orders), 0),
  COALESCE((SELECT max(order_number) FROM customer_mock_orders), 0), 1),
  EXISTS (SELECT 1 FROM operational_orders) OR EXISTS (SELECT 1 FROM customer_mock_orders));

ALTER TABLE customer_mock_orders ALTER COLUMN order_number SET NOT NULL;
ALTER TABLE customer_mock_orders ALTER COLUMN order_number SET DEFAULT nextval('shared_order_number_seq');
