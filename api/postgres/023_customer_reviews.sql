CREATE TABLE customer_reviews (
  id uuid PRIMARY KEY,
  receipt_id uuid UNIQUE REFERENCES receipts(id) ON DELETE RESTRICT,
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment text NOT NULL DEFAULT '' CHECK (length(comment) <= 2000),
  reviewer_name text NOT NULL DEFAULT '' CHECK (length(reviewer_name) <= 100),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  submitter_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewed_by bigint REFERENCES operational_accounts(id)
);
CREATE INDEX customer_reviews_status_created_idx ON customer_reviews(status,created_at DESC);
CREATE INDEX customer_reviews_submitter_created_idx ON customer_reviews(submitter_hash,created_at DESC);
CREATE TABLE customer_review_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  review_id uuid NOT NULL REFERENCES customer_reviews(id) ON DELETE RESTRICT,
  actor_account_id bigint NOT NULL REFERENCES operational_accounts(id),
  action text NOT NULL CHECK (action IN ('approved','rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);
