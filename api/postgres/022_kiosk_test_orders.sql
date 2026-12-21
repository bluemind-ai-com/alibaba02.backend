ALTER TABLE customer_mock_orders DROP CONSTRAINT customer_mock_orders_order_source_check;
ALTER TABLE customer_mock_orders ADD CONSTRAINT customer_mock_orders_order_source_check
  CHECK (order_source IN ('restaurant','kassasystem'));
ALTER TABLE customer_mock_orders DROP CONSTRAINT customer_mock_orders_payment_method_check;
ALTER TABLE customer_mock_orders ADD CONSTRAINT customer_mock_orders_payment_method_check
  CHECK (payment_method IN ('swish','apple','google','visa','mastercard','card','cash'));
ALTER TABLE customer_mock_orders ADD COLUMN request_fingerprint text;
