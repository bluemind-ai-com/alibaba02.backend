CREATE TEMP TABLE catalog_test_product_ids(id text PRIMARY KEY);
INSERT INTO catalog_test_product_ids(id) VALUES
  ('sfiha-meat-vegetables'),('sfiha-meat-tahini'),('sfiha-lahm-bi-ajin'),
  ('sfiha-sambousek-cheese'),('sfiha-sambousek-meat'),('sfiha-asawer'),
  ('salads-tabbouleh'),('salads-fattoush'),('salads-baba-ganoush'),
  ('salads-hummus'),('salads-fries'),('salads-fried-kibbeh'),
  ('salads-grilled-kibbeh'),('salads-tripoli-kibbeh'),
  ('drinks-coca-cola'),('drinks-coca-cola-zero'),('drinks-pepsi'),
  ('drinks-pepsi-max'),('drinks-fanta-orange'),('drinks-fanta-exotic'),
  ('drinks-sprite'),('drinks-7up'),('drinks-powerking'),('drinks-vimto'),('drinks-water'),
  ('sauces-garlic'),('sauces-hot'),('sauces-curry'),('sauces-bearnaise');

CREATE TEMP TABLE catalog_test_option_ids(id text PRIMARY KEY);
INSERT INTO catalog_test_option_ids(id)
SELECT o.id FROM operational_product_options o
WHERE o.product_id IN (SELECT id FROM catalog_test_product_ids)
   OR o.group_id IN (
     SELECT g.id FROM operational_option_groups g
     WHERE g.id IN (g.product_id || '-extras', g.product_id || '-drink')
   );

-- Historical order names and prices remain intact; only live catalog references are detached.
UPDATE operational_order_item_options SET option_id = NULL
WHERE option_id IN (SELECT id FROM catalog_test_option_ids);
UPDATE operational_order_items SET product_id = NULL
WHERE product_id IN (SELECT id FROM catalog_test_product_ids);

DELETE FROM operational_product_options WHERE id IN (SELECT id FROM catalog_test_option_ids);
DELETE FROM operational_option_groups
WHERE product_id IN (SELECT id FROM catalog_test_product_ids)
   OR id IN (product_id || '-extras', product_id || '-drink');
DELETE FROM operational_products WHERE id IN (SELECT id FROM catalog_test_product_ids);
DELETE FROM product_categories WHERE id IN ('sfiha','salads','drinks','sauces')
  AND NOT EXISTS (SELECT 1 FROM operational_products WHERE operational_products.category_id = product_categories.id);
DROP TABLE catalog_test_option_ids;
DROP TABLE catalog_test_product_ids;
