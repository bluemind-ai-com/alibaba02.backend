import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { seedCatalog, readCatalog } from "./catalog.js";

const db = new PGlite();
try {
  const names = { 1:"operations",2:"google_identity",4:"customer_support",5:"customer_feedback",6:"customer_avatar",7:"customer_refresh",8:"customer_cart",9:"mock_payments",10:"mock_order_lifecycle",11:"mock_delivery",12:"mock_payment_status",13:"customer_delivery_address",14:"shared_order_numbers",15:"messaging",16:"catalog_management" };
  for (const [version, name] of Object.entries(names)) {
    await db.exec(await readFile(new URL(`./postgres/${version.padStart(3,"0")}_${name}.sql`, import.meta.url), "utf8"));
  }
  assert.equal(await seedCatalog(db), true);
  assert.equal(await seedCatalog(db), false);
  await db.query("INSERT INTO product_categories(id,name) VALUES('salads','Old test category')");
  await db.query("INSERT INTO operational_products(id,category_id,name,price_ore) VALUES('salads-hummus','salads','Old test item',6500)");
  await db.query("INSERT INTO operational_product_options(id,product_id,name,price_ore) VALUES('salads-hummus-extra','salads-hummus','Old test option',1500)");
  await db.query("INSERT INTO operational_option_groups(id,product_id,name,kind) VALUES('chicken-shawarma-wrap-extras','chicken-shawarma-wrap','Old extras','multiple')");
  await db.query("INSERT INTO operational_product_options(id,product_id,group_id,name,price_ore) VALUES('chicken-shawarma-wrap-extras-old','chicken-shawarma-wrap','chicken-shawarma-wrap-extras','Old paid extra',1500)");
  const orderId = "00000000-0000-4000-8000-000000000017";
  await db.query("INSERT INTO operational_orders(id,status,fulfilment,total_ore) VALUES($1,'new','pickup',8000)", [orderId]);
  const itemId = (await db.query("INSERT INTO operational_order_items(order_id,product_id,product_name,quantity,unit_price_ore) VALUES($1,'salads-hummus','Historical item',1,6500) RETURNING id", [orderId])).rows[0].id;
  await db.query("INSERT INTO operational_order_item_options(item_id,option_id,option_name,unit_price_ore) VALUES($1,'salads-hummus-extra','Historical option',1500)", [itemId]);
  await db.exec(await readFile(new URL("./postgres/017_remove_test_catalog.sql", import.meta.url), "utf8"));
  const menu = await readCatalog(db);
  assert.equal(menu.products.length, 70);
  assert.equal(menu.products.filter(x => x.category_id === "pizza").length, 23);
  assert.equal(menu.products.filter(x => x.category_id === "mandi").length, 2);
  assert.equal((await db.query("SELECT count(*)::integer AS n FROM catalog_offers")).rows[0].n, 0);
  const chicken = menu.products.find(x => x.id === "chicken-shawarma-arabic");
  const meat = menu.products.find(x => x.id === "meat-shawarma-arabic");
  assert.equal(chicken.price_ore, 12500);
  assert.equal(meat.price_ore, 13500);
  assert.deepEqual(chicken.groups.find(x => x.id.endsWith("-size")).options.map(x => x.price_ore), [0,7500]);
  assert.deepEqual(meat.groups.find(x => x.id.endsWith("-size")).options.map(x => x.price_ore), [0,8500]);
  assert.equal(menu.products.find(x => x.id === "pizza-23-marinara").price_ore, 13500);
  assert.equal((await db.query("SELECT count(*)::integer AS n FROM operational_option_groups WHERE id='chicken-shawarma-wrap-extras'")).rows[0].n, 0);
  const history = (await db.query("SELECT i.product_id,i.product_name,i.unit_price_ore,o.option_id,o.option_name,o.unit_price_ore AS option_price FROM operational_order_items i JOIN operational_order_item_options o ON o.item_id=i.id WHERE i.order_id=$1", [orderId])).rows[0];
  assert.deepEqual(history, { product_id: null, product_name: "Historical item", unit_price_ore: 6500, option_id: null, option_name: "Historical option", option_price: 1500 });
  console.log("Catalog cleanup: 70 approved products, 23 pizzas, 0 offers; historical order snapshot preserved.");
} finally {
  await db.close();
}
