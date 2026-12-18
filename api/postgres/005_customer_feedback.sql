ALTER TABLE customer_complaints DROP CONSTRAINT customer_complaints_category_check;
ALTER TABLE customer_complaints ADD CONSTRAINT customer_complaints_category_check
  CHECK (category IN ('order', 'food', 'delivery', 'other', 'complaint', 'suggestion', 'praise'));
