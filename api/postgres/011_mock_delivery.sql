ALTER TABLE customer_mock_orders DROP CONSTRAINT customer_mock_orders_status_check;
ALTER TABLE customer_mock_orders ADD CONSTRAINT customer_mock_orders_status_check
  CHECK (status IN ('new','preparing','ready','picked','en_route','delivered'));
ALTER TABLE customer_mock_orders ADD COLUMN assigned_driver_account_id bigint REFERENCES operational_accounts(id);
ALTER TABLE customer_mock_orders ADD COLUMN picked_at timestamptz;
ALTER TABLE customer_mock_orders ADD COLUMN en_route_at timestamptz;
ALTER TABLE customer_mock_orders ADD COLUMN delivered_at timestamptz;
ALTER TABLE customer_mock_order_events DROP CONSTRAINT customer_mock_order_events_status_check;
ALTER TABLE customer_mock_order_events ADD CONSTRAINT customer_mock_order_events_status_check
  CHECK (status IN ('new','preparing','ready','picked','en_route','delivered'));
CREATE INDEX customer_mock_orders_driver_status_idx
  ON customer_mock_orders(assigned_driver_account_id,status,ready_at DESC);
