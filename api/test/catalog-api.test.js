import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresApp } from "../postgres-server.js";
import { seedCatalog } from "../catalog.js";

test("catalog is live, manager-only writes are audited, and required sizes are priced by server", async () => {
  const db = new PGlite();
  let server;
  try {
    const names = { 1:"operations",2:"google_identity",4:"customer_support",5:"customer_feedback",6:"customer_avatar",7:"customer_refresh",8:"customer_cart",9:"mock_payments",10:"mock_order_lifecycle",11:"mock_delivery",12:"mock_payment_status",13:"customer_delivery_address",14:"shared_order_numbers",15:"messaging",16:"catalog_management",17:"remove_test_catalog" };
    for (const [version, name] of Object.entries(names)) await db.exec(await readFile(new URL(`../postgres/${version.padStart(3,"0")}_${name}.sql`, import.meta.url), "utf8"));
    await seedCatalog(db);
    const tokens = { manager: "a".repeat(64), customer: "b".repeat(64) };
    for (const [role, token] of Object.entries(tokens)) {
      const account = (await db.query("INSERT INTO operational_accounts(email,password_hash,role) VALUES($1,'hash',$2) RETURNING id", [`${role}@test.invalid`, role])).rows[0];
      await db.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), account.id]);
      if (role === "customer") await db.query("INSERT INTO customer_profiles(account_id,display_name) VALUES($1,'Customer')", [account.id]);
    }
    const pool = { query: (...args) => db.query(...args), connect: async () => ({ query: (...args) => db.query(...args), release() {} }) };
    const app = createPostgresApp(pool, { origins: ["https://kiosk.test"] });
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const request = async (path, role, method = "GET", body, origin = "https://kiosk.test", key) => {
      const response = await fetch(base + path, { method, headers: { origin, ...(role ? { authorization: `Bearer ${tokens[role]}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...(key ? { "idempotency-key": key } : {}) }, body: body && JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    };
    const publicMenu = await request("/menu/catalog");
    assert.equal(publicMenu.status, 200);
    assert.equal(publicMenu.data.products.length, 70);
    assert.equal((await request("/admin/catalog", "customer")).status, 403);
    assert.equal((await request("/admin/catalog/products/chicken-shawarma-arabic", "customer", "PUT", { priceOre: 1 })).status, 403);
    assert.equal((await request("/admin/catalog/products/chicken-shawarma-arabic", "manager", "PUT", { priceOre: 12600 }, "https://evil.test")).status, 403);
    const updated = await request("/admin/catalog/products/chicken-shawarma-arabic", "manager", "PUT", { priceOre: 12600 });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.item.price_ore, 12600);
    assert.equal((await request("/menu/catalog")).data.products.find(x => x.id === "chicken-shawarma-arabic").price_ore, 12600);
    assert.equal((await request("/admin/catalog/audit", "manager")).data.changes.length, 1);
    assert.equal((await request("/menu/quote", null, "POST", { items: [{ productId: "chicken-shawarma-arabic", quantity: 1, optionIds: [] }] })).status, 400);
    assert.equal((await request("/menu/quote", null, "POST", { items: [{ productId: "chicken-shawarma-arabic", quantity: 1, optionIds: ["chicken-shawarma-arabic-size-xl"] }] })).data.totalOre, 20100);
    const missingSize = await request("/orders", "customer", "POST", { fulfilment: "pickup", items: [{ productId: "chicken-shawarma-arabic", quantity: 1, optionIds: [] }] }, "https://kiosk.test", "missing-size-test-01");
    assert.equal(missingSize.status, 400);
    const body = { fulfilment: "pickup", items: [{ productId: "chicken-shawarma-arabic", quantity: 1, optionIds: ["chicken-shawarma-arabic-size-xl"] }] };
    const created = await request("/orders", "customer", "POST", body, "https://kiosk.test", "priced-size-test-01");
    assert.equal(created.status, 201);
    assert.equal(created.data.total_ore, 20100);
    assert.equal((await request("/orders", "customer", "POST", body, "https://kiosk.test", "priced-size-test-01")).status, 200);
    assert.equal((await request("/admin/catalog/products/chicken-shawarma-arabic", "manager", "PUT", { priceOre: 13000 })).status, 200);
    const oldOrder = await request(`/orders/${created.data.id}`, "customer");
    assert.equal(oldOrder.data.items[0].unit_price_ore, 12600);
    assert.equal(oldOrder.data.items[0].options[0].unit_price_ore, 7500);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
