CREATE TABLE operational_kiosk_devices (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  secret_hash text NOT NULL UNIQUE,
  provisioned_by bigint NOT NULL REFERENCES operational_accounts(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz
);
CREATE INDEX operational_kiosk_devices_active_idx ON operational_kiosk_devices(id) WHERE active;
ALTER TABLE customer_mock_orders ADD COLUMN kiosk_device_id uuid REFERENCES operational_kiosk_devices(id);
CREATE UNIQUE INDEX customer_mock_orders_device_request_idx ON customer_mock_orders(kiosk_device_id, request_id) WHERE kiosk_device_id IS NOT NULL;
