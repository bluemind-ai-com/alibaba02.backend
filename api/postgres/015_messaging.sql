CREATE TABLE order_conversations (
  id uuid PRIMARY KEY,
  mock_order_id uuid REFERENCES customer_mock_orders(id) ON DELETE CASCADE,
  operational_order_id uuid REFERENCES operational_orders(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('restaurant', 'driver')),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(mock_order_id, operational_order_id) = 1)
);
CREATE UNIQUE INDEX order_conversations_mock_unique ON order_conversations(mock_order_id, channel) WHERE mock_order_id IS NOT NULL;
CREATE UNIQUE INDEX order_conversations_operational_unique ON order_conversations(operational_order_id, channel) WHERE operational_order_id IS NOT NULL;
CREATE INDEX order_conversations_updated_idx ON order_conversations(updated_at DESC);

CREATE TABLE order_conversation_participants (
  conversation_id uuid NOT NULL REFERENCES order_conversations(id) ON DELETE CASCADE,
  account_id bigint NOT NULL REFERENCES operational_accounts(id) ON DELETE CASCADE,
  last_read_message_id bigint,
  last_read_at timestamptz,
  PRIMARY KEY (conversation_id, account_id)
);
CREATE INDEX order_conversation_participants_account_idx ON order_conversation_participants(account_id, conversation_id);

CREATE TABLE order_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES order_conversations(id) ON DELETE CASCADE,
  sender_account_id bigint NOT NULL REFERENCES operational_accounts(id),
  sender_role text NOT NULL CHECK (sender_role IN ('customer','staff','manager','driver')),
  client_message_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, sender_account_id, client_message_id)
);
CREATE INDEX order_messages_conversation_idx ON order_messages(conversation_id, id DESC);

CREATE TABLE order_message_receipts (
  message_id bigint NOT NULL REFERENCES order_messages(id) ON DELETE CASCADE,
  account_id bigint NOT NULL REFERENCES operational_accounts(id) ON DELETE CASCADE,
  delivered_at timestamptz,
  read_at timestamptz,
  PRIMARY KEY (message_id, account_id)
);
CREATE INDEX order_message_receipts_account_idx ON order_message_receipts(account_id, read_at) WHERE read_at IS NULL;

CREATE TABLE customer_message_push_subscriptions (
  account_id bigint NOT NULL REFERENCES operational_accounts(id) ON DELETE CASCADE,
  endpoint_hash text NOT NULL,
  subscription jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, endpoint_hash)
);
