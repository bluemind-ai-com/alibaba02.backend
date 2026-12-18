import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openStore } from "../store.js";
import { createApp } from "../app.js";
import { provisionOperationalAccount } from "../operations.js";

const origin = "http://localhost:5173";
async function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "alibaba-operations-test-"));
  const store = openStore(path.join(directory, "data"));
  const app = createApp(store);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (endpoint, { method = "GET", body, token, requestOrigin, headers = {} } = {}) => {
    const response = await fetch(base + endpoint, {
      method,
      headers: {
        ...(method !== "GET" ? { origin: requestOrigin ?? origin } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, headers: response.headers, data: await response.json().catch(() => null) };
  };
  const account = async (role, email) => provisionOperationalAccount(store.db, { role, email, password: "Strong-test-password-2026" });
  const login = async email => {
    const result = await request("/api/v1/auth/login", { method: "POST", body: { email, password: "Strong-test-password-2026" } });
    assert.equal(result.status, 200);
    return result.data.token;
  };
  return { store, request, account, login, base };
}

test("health, login validation, hashed sessions, logout and denied origins", async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.request("/api/health")).data, { status: "healthy", database: "connected" });
  assert.equal((await f.request("/api/v1/auth/me")).status, 401);
  assert.equal((await f.request("/api/v1/auth/login", { method: "POST", body: {} })).status, 400);
  await f.account("manager", "manager@example.com");
  assert.equal((await f.request("/api/v1/auth/login", { method: "POST", body: { email: "manager@example.com", password: "incorrect-password" } })).status, 401);
  assert.equal((await f.request("/api/v1/auth/login", { method: "POST", requestOrigin: "https://untrusted.example", body: { email: "manager@example.com", password: "Strong-test-password-2026" } })).status, 403);
  const token = await f.login("manager@example.com");
  assert.equal(f.store.db.prepare("SELECT token_hash FROM operational_sessions").get().token_hash === token, false);
  assert.equal((await f.request("/api/v1/auth/me", { token })).data.user.role, "manager");
  assert.equal((await f.request("/api/v1/auth/logout", { method: "POST", token })).status, 200);
  assert.equal((await f.request("/api/v1/auth/me", { token })).status, 401);
});

test("role boundaries and per-user order/delivery isolation", async t => {
  const f = await fixture(t);
  const customer1 = await f.account("customer", "c1@example.com");
  const customer2 = await f.account("customer", "c2@example.com");
  const driver1 = await f.account("driver", "d1@example.com");
  const driver2 = await f.account("driver", "d2@example.com");
  await f.account("staff", "staff@example.com");
  await f.account("manager", "manager@example.com");
  const db = f.store.db;
  db.prepare("INSERT INTO customer_profiles(account_id,display_name) VALUES(?,?)").run(customer1, "Example 1");
  db.prepare("INSERT INTO customer_profiles(account_id,display_name) VALUES(?,?)").run(customer2, "Example 2");
  const c1 = db.prepare("SELECT id FROM customer_profiles WHERE account_id=?").get(customer1).id;
  const c2 = db.prepare("SELECT id FROM customer_profiles WHERE account_id=?").get(customer2).id;
  db.prepare("INSERT INTO operational_orders(id,customer_id,status,fulfilment,total_ore) VALUES(?,?,'ready','delivery',?)").run("order-1", c1, 12500);
  db.prepare("INSERT INTO operational_orders(id,customer_id,status,fulfilment,total_ore) VALUES(?,?,'ready','delivery',?)").run("order-2", c2, 9900);
  db.prepare("INSERT INTO operational_deliveries(id,order_id,driver_account_id,status,address) VALUES(?,?,?,'ready',?)").run("delivery-1", "order-1", driver1, "Example address 1");
  db.prepare("INSERT INTO operational_deliveries(id,order_id,driver_account_id,status,address) VALUES(?,?,?,'ready',?)").run("delivery-2", "order-2", driver2, "Example address 2");
  const ct1 = await f.login("c1@example.com"), dt1 = await f.login("d1@example.com"), staff = await f.login("staff@example.com"), manager = await f.login("manager@example.com");
  assert.equal((await f.request("/api/v1/orders", { token: ct1 })).status, 403);
  assert.equal((await f.request("/api/v1/orders", { token: dt1 })).status, 403);
  assert.deepEqual((await f.request("/api/v1/my/orders", { token: ct1 })).data.orders.map(x => x.id), ["order-1"]);
  assert.equal((await f.request("/api/v1/my/orders", { token: dt1 })).status, 403);
  assert.deepEqual((await f.request("/api/v1/my/deliveries", { token: dt1 })).data.deliveries.map(x => x.id), ["delivery-1"]);
  assert.equal((await f.request("/api/v1/my/deliveries", { token: ct1 })).status, 403);
  assert.equal((await f.request("/api/v1/orders", { token: staff })).data.orders.length, 2);
  assert.equal((await f.request("/api/v1/orders", { token: manager })).data.orders.length, 2);
  db.prepare("UPDATE operational_accounts SET active=0 WHERE id=?").run(driver1);
  assert.equal((await f.request("/api/v1/my/deliveries", { token: dt1 })).status, 401);
  assert.equal((await f.request("/api/v1/orders")).status, 401);
});

test("database persists across reopen and rejects broken references or invalid money", async t => {
  const f = await fixture(t);
  const db = f.store.db;
  db.prepare("INSERT INTO product_categories(id,name) VALUES('grill','Grill')").run();
  db.prepare("INSERT INTO operational_products(id,category_id,name,price_ore) VALUES('meal','grill','Demo meal',12500)").run();
  assert.throws(() => db.prepare("INSERT INTO operational_products(id,category_id,name,price_ore) VALUES('bad','missing','Invalid',100)").run());
  assert.throws(() => db.prepare("INSERT INTO operational_products(id,category_id,name,price_ore) VALUES('bad','grill','Invalid',-1)").run());
  const reopened = openStore(f.store.directory);
  assert.equal(reopened.db.prepare("SELECT name FROM operational_products WHERE id='meal'").get().name, "Demo meal");
  reopened.db.close();
});

test("preflight allows only configured origins and login throttles repeated attempts", async t => {
  const f = await fixture(t);
  const allowed = await fetch(f.base + "/api/v1/auth/login", {
    method: "OPTIONS", headers: { origin: "http://localhost:5175", "access-control-request-method": "POST" },
  });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:5175");
  const denied = await fetch(f.base + "/api/v1/auth/login", {
    method: "OPTIONS", headers: { origin: "https://untrusted.example", "access-control-request-method": "POST" },
  });
  assert.equal(denied.status, 403);
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.equal((await f.request("/api/v1/auth/login", { method: "POST", body: { email: "unknown@example.com", password: "invalid-password" } })).status, 401);
  }
  assert.equal((await f.request("/api/v1/auth/login", { method: "POST", body: { email: "unknown@example.com", password: "invalid-password" } })).status, 429);
});

test("delivery order prices, idempotency, preparation, assignment and delivery lifecycle", async t => {
  const f = await fixture(t), db = f.store.db;
  const customerId = await f.account("customer", "buyer@example.com");
  const otherCustomer = await f.account("customer", "other@example.com");
  const driverId = await f.account("driver", "driver@example.com");
  await f.account("driver", "other-driver@example.com");
  await f.account("staff", "cook@example.com");
  await f.account("manager", "manager@example.com");
  db.prepare("INSERT INTO customer_profiles(account_id,display_name) VALUES(?,?)").run(customerId, "Buyer");
  db.prepare("INSERT INTO customer_profiles(account_id,display_name) VALUES(?,?)").run(otherCustomer, "Other");
  db.prepare("INSERT INTO product_categories(id,name) VALUES('food','Food')").run();
  db.prepare("INSERT INTO operational_products(id,category_id,name,price_ore) VALUES('meal','food','Meal',14000)").run();
  db.prepare("INSERT INTO operational_product_options(id,product_id,name,price_ore) VALUES('extra','meal','Extra',2000)").run();
  const customer = await f.login("buyer@example.com"), other = await f.login("other@example.com");
  const staff = await f.login("cook@example.com"), manager = await f.login("manager@example.com");
  const driver = await f.login("driver@example.com"), wrongDriver = await f.login("other-driver@example.com");
  const input = { fulfilment: "delivery", items: [{ productId: "meal", quantity: 2, optionIds: ["extra"] }],
    delivery: { address: "Examplegatan 1", contactPhone: "0000000000", instructions: "Example only" } };
  const create = (body, key = "unique-delivery-request-1") => f.request("/api/v1/orders", {
    method: "POST", token: customer, body, headers: { "idempotency-key": key },
  });
  assert.equal((await create({ ...input, totalOre: 1 })).status, 400);
  assert.equal((await create({ ...input, items: [{ productId: "meal", quantity: 1, optionIds: ["extra", "extra"] }] })).status, 400);
  assert.equal((await create({ ...input, items: [{ productId: "meal", quantity: 1, optionIds: ["missing"] }] })).status, 400);
  const created = await create(input);
  assert.equal(created.status, 201);
  const orderId = created.data.id, deliveryId = created.data.delivery.id;
  assert.equal(created.data.order_number, 1);
  assert.equal(created.data.total_ore, 32000);
  assert.equal(created.data.items[0].quantity, 2);
  assert.equal(created.data.items[0].options[0].unit_price_ore, 2000);
  assert.ok(Date.parse(created.data.created_at));
  assert.equal(created.data.payment_status, "pending");
  assert.equal((await create(input)).status, 200);
  assert.equal((await create({ ...input, items: [{ productId: "meal", quantity: 1 }] })).status, 409);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM operational_orders").get().count, 1);
  assert.equal((await f.request(`/api/v1/orders/${orderId}`, { token: other })).status, 403);
  assert.equal((await f.request(`/api/v1/orders/${orderId}/cancel`, { method: "POST", token: other })).status, 403);
  assert.equal((await f.request(`/api/v1/orders/${orderId}/accept`, { method: "POST", token: customer, body: { preparationMinutes: 15 } })).status, 403);
  assert.equal((await f.request(`/api/v1/orders/${orderId}/assign-driver`, { method: "POST", token: staff, body: { driverAccountId: driverId } })).status, 409);
  const accepted = await f.request(`/api/v1/orders/${orderId}/accept`, { method: "POST", token: staff, body: { preparationMinutes: 15 } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.status, "preparing");
  assert.equal(accepted.data.preparation_minutes, 15);
  assert.equal(Date.parse(accepted.data.preparation_ends_at) - Date.parse(accepted.data.accepted_at), 15 * 60_000);
  assert.equal((await f.request(`/api/v1/orders/${orderId}/accept`, { method: "POST", token: staff, body: { preparationMinutes: 15 } })).status, 409);
  assert.equal((await f.request(`/api/v1/orders/${orderId}/complete`, { method: "POST", token: staff })).status, 409);
  assert.equal((await f.request(`/api/v1/orders/${orderId}/ready`, { method: "POST", token: staff })).data.status, "ready");
  assert.equal((await f.request("/api/v1/my/deliveries", { token: driver })).data.deliveries.length, 0);
  assert.equal((await f.request(`/api/v1/orders/${orderId}/assign-driver`, { method: "POST", token: staff, body: { driverAccountId: driverId } })).status, 200);
  assert.equal((await f.request("/api/v1/my/deliveries", { token: driver })).data.deliveries[0].id, deliveryId);
  assert.equal((await f.request(`/api/v1/deliveries/${deliveryId}/pickup`, { method: "POST", token: wrongDriver })).status, 404);
  assert.equal((await f.request(`/api/v1/deliveries/${deliveryId}/deliver`, { method: "POST", token: driver })).status, 409);
  assert.equal((await f.request(`/api/v1/deliveries/${deliveryId}/pickup`, { method: "POST", token: driver })).data.status, "picked");
  assert.equal((await f.request(`/api/v1/orders/${orderId}`, { token: staff })).data.status, "dispatched");
  assert.equal((await f.request(`/api/v1/deliveries/${deliveryId}/en-route`, { method: "POST", token: driver })).data.status, "en_route");
  assert.equal((await f.request(`/api/v1/deliveries/${deliveryId}/deliver`, { method: "POST", token: driver })).data.status, "delivered");
  assert.equal((await f.request(`/api/v1/deliveries/${deliveryId}/deliver`, { method: "POST", token: driver })).status, 409);
  const finished = (await f.request(`/api/v1/orders/${orderId}`, { token: customer })).data;
  assert.deepEqual(finished.events.map(row => row.status), ["new", "preparing", "ready", "dispatched", "delivered"]);
  assert.ok(finished.delivered_at);
  assert.equal((await f.request("/api/v1/analytics/sales", { token: staff })).status, 403);
  assert.equal((await f.request("/api/v1/analytics/sales", { token: manager })).data.sales_ore, 0);
  // Test fixture only: no API route permits a browser to confirm payment.
  db.prepare("UPDATE operational_payments SET status='paid' WHERE order_id=?").run(orderId);
  db.prepare("UPDATE operational_products SET price_ore=1 WHERE id='meal'").run();
  const sales = (await f.request("/api/v1/analytics/sales", { token: manager })).data;
  assert.equal(sales.orders, 1);
  assert.equal(sales.sales_ore, 32000);
  assert.equal(sales.products[0].quantity, 2);
  assert.equal(sales.products[0].sales_ore, 32000);
  assert.equal((await f.request("/api/v1/my/orders", { token: other })).data.orders.length, 0);
  assert.equal((await f.request("/api/v1/payments/confirm", { method: "POST", token: customer, body: { orderId } })).status, 404);
  const reopened = openStore(f.store.directory);
  assert.equal(reopened.db.prepare("SELECT status FROM operational_orders WHERE id=?").get(orderId).status, "delivered");
  assert.equal(reopened.db.prepare("SELECT COUNT(*) AS count FROM operational_order_status_events WHERE order_id=?").get(orderId).count, 5);
  reopened.db.close();
});

test("pickup completion and cancellation exclude unpaid or cancelled sales", async t => {
  const f = await fixture(t), db = f.store.db;
  await f.account("staff", "staff2@example.com");
  await f.account("manager", "manager2@example.com");
  db.prepare("INSERT INTO product_categories(id,name) VALUES('food','Food')").run();
  db.prepare("INSERT INTO operational_products(id,category_id,name,price_ore) VALUES('meal','food','Meal',5000)").run();
  const staff = await f.login("staff2@example.com"), manager = await f.login("manager2@example.com");
  const create = key => f.request("/api/v1/orders", { method: "POST", token: staff,
    headers: { "idempotency-key": key }, body: { fulfilment: "pickup", customerName: "Demo", items: [{ productId: "meal", quantity: 3 }] } });
  const first = await create("pickup-example-key-01"), second = await create("pickup-example-key-02");
  assert.equal(first.status, 201); assert.equal(second.data.order_number, 2);
  assert.equal((await f.request(`/api/v1/orders/${second.data.id}/cancel`, { method: "POST", token: staff })).data.status, "cancelled");
  assert.equal((await f.request(`/api/v1/orders/${second.data.id}/accept`, { method: "POST", token: staff, body: { preparationMinutes: 10 } })).status, 409);
  await f.request(`/api/v1/orders/${first.data.id}/accept`, { method: "POST", token: staff, body: { preparationMinutes: 10 } });
  await f.request(`/api/v1/orders/${first.data.id}/ready`, { method: "POST", token: staff });
  assert.equal((await f.request(`/api/v1/orders/${first.data.id}/complete`, { method: "POST", token: staff })).data.status, "completed");
  assert.equal((await f.request("/api/v1/analytics/sales", { token: manager })).data.sales_ore, 0);
  db.prepare("UPDATE operational_payments SET status='paid' WHERE order_id IN (?,?)").run(first.data.id, second.data.id);
  const sales = (await f.request("/api/v1/analytics/sales", { token: manager })).data;
  assert.equal(sales.orders, 1); assert.equal(sales.sales_ore, 15000); assert.equal(sales.products[0].quantity, 3);
});
