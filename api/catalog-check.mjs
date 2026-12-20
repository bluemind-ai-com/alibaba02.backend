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
  const menu = await readCatalog(db);
  assert.equal(menu.products.length, 99);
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
  console.log("Catalog seed: 70 approved base products, 29 retained products, 23 pizzas, 0 offers; idempotent.");
} finally {
  await db.close();
}
