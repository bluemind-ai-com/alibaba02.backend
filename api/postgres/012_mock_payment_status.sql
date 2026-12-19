ALTER TABLE customer_mock_orders
  ADD COLUMN IF NOT EXISTS mock_payment_status text NOT NULL DEFAULT 'succeeded'
    CHECK (mock_payment_status = 'succeeded');
