import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresApp } from "../postgres-server.js";
import { seedCatalog } from "../catalog.js";
import { parseAnalyticsRange } from "../analytics.js";

test("Stockholm reporting periods and range validation", () => {
  const now = new Date("2026-03-29T22:30:00Z");
  assert.deepEqual([parseAnalyticsRange({ period: "today" }, now).from, parseAnalyticsRange({ period: "yesterday" }, now).from], ["2026-03-30", "2026-03-29"]);
  assert.equal(parseAnalyticsRange({ period: "week" }, now).from, "2026-03-30");
  assert.equal(parseAnalyticsRange({ period: "month" }, now).from, "2026-03-01");
  assert.equal(parseAnalyticsRange({ period: "year" }, now).from, "2026-01-01");
  assert.throws(() => parseAnalyticsRange({ from: "2026-01-01", to: "2027-12-31" }, now));
});

test("catalog is live, manager-only writes are audited, and required sizes are priced by server", async () => {
  const db = new PGlite();
  let server;
  try {
    const names = { 1:"operations",2:"google_identity",4:"customer_support",5:"customer_feedback",6:"customer_avatar",7:"customer_refresh",8:"customer_cart",9:"mock_payments",10:"mock_order_lifecycle",11:"mock_delivery",12:"mock_payment_status",13:"customer_delivery_address",14:"shared_order_numbers",15:"messaging",16:"catalog_management",17:"remove_test_catalog",18:"analytics" };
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
    assert.equal((await request("/analytics/sales")).status, 401);
    assert.equal((await request("/analytics/sales", "customer")).status, 403);
    const beforeCapture = await request("/analytics/sales", "manager");
    assert.equal(beforeCapture.status, 200);
    assert.equal(beforeCapture.data.sales.capturedOre, 0);
    await db.query(`INSERT INTO operational_payments(id,order_id,status,amount_ore) VALUES('00000000-0000-4000-8000-000000000001',$1,'paid',20100)`, [created.data.id]);
    assert.equal((await request("/analytics/sales", "manager")).data.sales.capturedOre, 0);
    await db.query(`INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,confirmed_at)
      VALUES('00000000-0000-4000-8000-000000000002','capture-1',$1,'00000000-0000-4000-8000-000000000001','capture','confirmed',20100,'card',now())`, [created.data.id]);
    await db.query(`INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,confirmed_at)
      VALUES('00000000-0000-4000-8000-000000000003','refund-1',$1,'00000000-0000-4000-8000-000000000001','refund','confirmed',5000,'card',now())`, [created.data.id]);
    const sales = await request("/analytics/sales?from=2026-12-20&to=2026-12-21", "manager");
    assert.equal(sales.status, 200);
    assert.equal(sales.data.sales.capturedOre, 20100);
    assert.equal(sales.data.sales.refundedOre, 5000);
    assert.equal(sales.data.sales.netOre, 15100);
    assert.equal((await request("/analytics/refunds?from=2026-12-20&to=2026-12-21", "manager")).data.refundedOre, 5000);
    await db.query(`INSERT INTO operational_orders(id,status,fulfilment,total_ore,order_source)
      VALUES('00000000-0000-4000-8000-000000000004','completed','pickup',10000,'kassasystem'),
            ('00000000-0000-4000-8000-000000000005','new','pickup',20000,'restaurant')`);
    await db.query(`INSERT INTO operational_payments(id,order_id,status,amount_ore) VALUES
      ('00000000-0000-4000-8000-000000000006','00000000-0000-4000-8000-000000000004','paid',10000)`);
    await db.query(`INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,confirmed_at)
      VALUES('00000000-0000-4000-8000-000000000007','capture-2','00000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000006','capture','confirmed',10000,'cash',now())`);
    const combined = await request("/analytics/overview?from=2026-12-20&to=2026-12-21", "manager");
    assert.equal(combined.data.orders.total, 3);
    assert.equal(combined.data.orders.unpaid, 1);
    assert.equal(combined.data.sales.capturedOre, 30100);
    assert.equal(combined.data.sales.netOre, 25100);
    const customerAccount = (await db.query("SELECT id FROM operational_accounts WHERE email='customer@test.invalid'")).rows[0].id;
    await db.query(`INSERT INTO customer_mock_orders(id,account_id,request_id,reference,payment_method,fulfilment,lines,total_ore)
      VALUES('00000000-0000-4000-8000-000000000010',$1,'00000000-0000-4000-8000-000000000011','TEST-ANALYTICS','swish','pickup','[]',99900)`, [customerAccount]);
    assert.equal((await request("/analytics/overview?from=2026-12-20&to=2026-12-21", "manager")).data.orders.total, 3);
    const unsold = await request("/analytics/products?from=2026-12-20&to=2026-12-21&product=pizza-01-margherita", "manager");
    assert.equal(unsold.data.products.length, 1);
    assert.equal(unsold.data.products[0].quantity, 0);
    const sold = await request("/analytics/products?from=2026-12-20&to=2026-12-21&product=chicken-shawarma-arabic", "manager");
    assert.equal(sold.data.products[0].quantity, 1);
    assert.equal(sold.data.products[0].options[0].option_name, "XL");
    const channels = await request("/analytics/channels?from=2026-12-20&to=2026-12-21", "manager");
    assert.equal(channels.status, 200);
    assert.equal(channels.data.channels.find(x => x.channel === "KASSASYSTEM").netOre, 10000);
    const comparison = await request("/analytics/comparison?from=2026-12-20&to=2026-12-21", "manager");
    assert.equal(comparison.status, 200);
    assert.equal(comparison.data.current.netOre, 25100);
    assert.equal(comparison.data.previous.netOre, 0);
    assert.equal(comparison.data.changePercent, null);
    await assert.rejects(db.query(`INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,confirmed_at)
      VALUES('00000000-0000-4000-8000-000000000008','capture-2','00000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000006','capture','confirmed',10000,'cash',now())`));
    assert.equal((await request("/analytics/sales?from=2026-12-20&to=2026-12-21", "manager")).data.sales.capturedOre, 30100);
    await assert.rejects(db.query(`INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,confirmed_at)
      VALUES('00000000-0000-4000-8000-000000000009','excess-refund','${created.data.id}','00000000-0000-4000-8000-000000000001','refund','confirmed',20100,'card',now())`));
    await assert.rejects(db.query(`DELETE FROM financial_events WHERE event_key='capture-1'`));
    assert.equal((await request("/analytics/sales?from=2026-12-22&to=2026-12-20", "manager")).status, 400);
    const dst = (await db.query(`SELECT
      EXTRACT(EPOCH FROM (('2026-03-30'::date::timestamp AT TIME ZONE 'Europe/Stockholm') - ('2026-03-29'::date::timestamp AT TIME ZONE 'Europe/Stockholm'))) / 3600 AS spring_hours,
      EXTRACT(EPOCH FROM (('2026-10-26'::date::timestamp AT TIME ZONE 'Europe/Stockholm') - ('2026-10-25'::date::timestamp AT TIME ZONE 'Europe/Stockholm'))) / 3600 AS autumn_hours`)).rows[0];
    assert.equal(Number(dst.spring_hours), 23);
    assert.equal(Number(dst.autumn_hours), 25);
    assert.equal((await request("/orders/00000000-0000-4000-8000-000000000005/cancel", "manager", "POST", { reason: "Test cancellation" })).status, 200);
    const cancellations = await request("/analytics/cancellations?from=2026-12-20&to=2026-12-21", "manager");
    assert.equal(cancellations.status, 200);
    assert.equal(cancellations.data.cancellations[0].reason, "Test cancellation");
    assert.equal(cancellations.data.cancellations[0].order_value_ore, 20000);
    assert.equal((await request(`/orders/${created.data.id}/cancel`, "manager", "POST", { reason: "Paid order cancelled" })).status, 200);
    assert.equal((await request("/analytics/sales?from=2026-12-20&to=2026-12-21", "manager")).data.sales.refundedOre, 5000);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
