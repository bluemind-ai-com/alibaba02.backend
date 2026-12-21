import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { createPostgresApp, migrate } from "../postgres-server.js";

const connectionString = process.env.TEST_DATABASE_URL;
test("PostgreSQL order lifecycle, persistence and authorization", { skip: !connectionString }, async () => {
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const admin = new Pool({ connectionString, max: 2 });
  let pool, server;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 4 });
    await migrate(pool);
    const bootstrapToken = randomBytes(32).toString("hex");
    const app = createPostgresApp(pool, { origins: ["http://localhost:5173"], bootstrapToken, mockPaymentEmails: ["buyer@test.invalid", "staff@test.invalid", "driver@test.invalid"] });
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = async (path, { method = "GET", token, body, key, origin = "http://localhost:5173" } = {}) => {
      const response = await fetch(`${base}${path}`, { method, headers: {
        origin, ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
        ...(key ? { "idempotency-key": key } : {}),
      }, body: body ? JSON.stringify(body) : undefined });
      return { status: response.status, data: await response.json() };
    };
    const password = `A-${randomBytes(20).toString("hex")}`;
    assert.equal((await request("/api/v1/auth/bootstrap", { method: "POST", body: { token: "wrong-token".repeat(4), email: "manager@test.invalid", password } })).status, 403);
    assert.equal((await request("/api/v1/auth/bootstrap", { method: "POST", body: { token: bootstrapToken, email: "manager@test.invalid", password } })).status, 201);
    assert.equal((await request("/api/v1/auth/bootstrap", { method: "POST", body: { token: bootstrapToken, email: "manager2@test.invalid", password } })).status, 409);
    const registered = await request("/api/v1/auth/register", { method: "POST", body: { email: "self@test.invalid", password, displayName: "Self" } });
    assert.equal(registered.status, 201);
    assert.equal(registered.data.user.role, "customer");
    assert.equal((await request("/api/v1/my/profile", { token: registered.data.token })).data.profile.display_name, "Self");
    assert.equal((await request("/api/v1/orders", { token: registered.data.token })).status, 403);
    assert.equal((await request("/api/v1/auth/login", { method: "POST", body: { email: "self@test.invalid", password: "WrongPassword123" } })).data.error, "Inloggningen misslyckades. F\u00f6rs\u00f6k igen.");
    const accountKey = createHash("sha256").update("self@test.invalid").digest("hex");
    await pool.query("INSERT INTO operational_login_throttle(account_key,failures,expires_at) VALUES($1,20,now()+interval '15 minutes') ON CONFLICT(account_key) DO UPDATE SET failures=20,expires_at=now()+interval '15 minutes'", [accountKey]);
    assert.equal((await request("/api/v1/auth/login", { method: "POST", body: { email: "self@test.invalid", password } })).status, 429);
    await pool.query("UPDATE operational_login_throttle SET expires_at=now()-interval '1 second' WHERE account_key=$1", [accountKey]);
    assert.equal((await request("/api/v1/auth/login", { method: "POST", body: { email: "self@test.invalid", password } })).status, 200);
    const malformedLogin = await request("/api/v1/auth/login", { method: "POST", body: { email: "bad", password: "" } });
    assert.equal(malformedLogin.status, 401);
    assert.equal(malformedLogin.data.error, "Inloggningen misslyckades. F\u00f6rs\u00f6k igen.");
    const manager = (await request("/api/v1/auth/login", { method: "POST", body: { email: "manager@test.invalid", password } })).data.token;
    const account = async (role, email) => {
      const response = await request("/api/v1/accounts", { method: "POST", token: manager, body: { role, email, password, displayName: role } });
      assert.equal(response.status, 201);
      return response.data.user.id;
    };
    await account("customer", "buyer@test.invalid");
    await account("customer", "other@test.invalid");
    await account("staff", "staff@test.invalid");
    const driverId = await account("driver", "driver@test.invalid");
    await pool.query("INSERT INTO product_categories(id,name) VALUES('food','Food')");
    await pool.query("INSERT INTO operational_products(id,category_id,name,price_ore) VALUES('meal','food','Meal',14000)");
    await pool.query("INSERT INTO operational_product_options(id,product_id,name,price_ore) VALUES('extra','meal','Extra',2000)");
    const login = async email => {
      const response = await request("/api/v1/auth/login", { method: "POST", body: { email, password } });
      assert.equal(response.status, 200);
      return response.data.token;
    };
    const buyer = await login("buyer@test.invalid"), other = await login("other@test.invalid");
    assert.deepEqual((await request("/api/v1/my/mock-payments/access", { token: buyer })).data, { enabled: true });
    assert.deepEqual((await request("/api/v1/my/mock-payments/access", { token: other })).data, { enabled: false });
    const mockRequest = { requestId: randomUUID(), method: "visa", fulfilment: "pickup", lines: [{ productKey: "demo:grill:meal", name: "Meal", quantity: 2, unitPriceOre: 14000, options: ["Extra"], selections: { extras: ["extra"] } }] };
    assert.equal((await request("/api/v1/my/mock-payments", { method: "POST", token: other, body: mockRequest })).status, 403);
    assert.equal((await request("/api/v1/my/mock-orders", { token: other })).status, 403);
    assert.equal((await request("/api/v1/my/mock-payments", { method: "POST", token: buyer, body: { ...mockRequest, cardNumber: "0000" } })).status, 400);
    const mockFirst = await request("/api/v1/my/mock-payments", { method: "POST", token: buyer, body: mockRequest });
    assert.equal(mockFirst.status, 201);
    assert.equal(mockFirst.data.order.demoOnly, true);
    assert.equal(mockFirst.data.order.order_number, 1);
    assert.equal(mockFirst.data.order.order_source, "restaurant");
    const mockRetry = await request("/api/v1/my/mock-payments", { method: "POST", token: buyer, body: mockRequest });
    assert.equal(mockRetry.status, 200);
    assert.equal(mockRetry.data.order.reference, mockFirst.data.order.reference);
    assert.equal(mockRetry.data.order.order_number, mockFirst.data.order.order_number);
    assert.equal((await request("/api/v1/my/mock-orders", { token: buyer })).data.orders.length, 1);
    assert.equal((await pool.query("SELECT count(*)::integer AS count FROM operational_orders")).rows[0].count, 0);
    const staff = await login("staff@test.invalid"), driver = await login("driver@test.invalid");
    const deliveryRequest = { ...mockRequest, requestId: randomUUID(), fulfilment: "delivery", delivery: { address: "Testgatan 1, Stockholm" } };
    const deliveryCreated = await request("/api/v1/my/mock-payments", { method: "POST", token: buyer, body: deliveryRequest });
    assert.equal(deliveryCreated.status, 201);
    assert.equal(deliveryCreated.data.order.order_number, 2);
    const testId = deliveryCreated.data.order.id;
    assert.equal((await request(`/api/v1/test/orders/${testId}/ready`, { method: "POST", token: staff, body: {} })).status, 409);
    assert.equal((await request(`/api/v1/test/orders/${testId}/accept`, { method: "POST", token: staff, body: { minutes: 20 } })).data.status, "preparing");
    assert.equal((await request(`/api/v1/test/orders/${testId}/ready`, { method: "POST", token: staff, body: {} })).data.status, "ready");
    assert.equal((await request(`/api/v1/test/orders/${testId}/ready`, { method: "POST", token: staff, body: {} })).status, 409);
    assert.equal((await request("/api/v1/test/deliveries", { token: driver })).data.deliveries.some(item => item.id === testId), true);
    assert.equal((await request(`/api/v1/test/deliveries/${testId}/status`, { method: "POST", token: staff, body: { status: "picked" } })).status, 403);
    assert.equal((await request(`/api/v1/test/deliveries/${testId}/status`, { method: "POST", token: driver, body: { status: "delivered" } })).status, 409);
    for (const status of ["picked", "en_route", "delivered"]) {
      assert.equal((await request(`/api/v1/test/deliveries/${testId}/status`, { method: "POST", token: driver, body: { status } })).data.order.status, status);
    }
    assert.equal((await request(`/api/v1/test/deliveries/${testId}/status`, { method: "POST", token: driver, body: { status: "delivered" } })).status, 409);
    const cartPath = "/api/v1/my/cart";
    const cartLine = { productKey: "demo:grill:meal", quantity: 2, selections: { extras: ["hot"] } };
    const addCart = { type: "add", requestId: randomUUID(), line: cartLine };
    assert.equal((await request(cartPath)).status, 401);
    assert.equal((await request(cartPath, { token: staff })).status, 403);
    assert.deepEqual((await request(cartPath, { token: buyer })).data.lines, []);
    assert.equal((await request(`${cartPath}/mutations`, { method: "POST", token: buyer, body: addCart, origin: "https://unapproved.invalid" })).status, 403);
    assert.equal((await request(`${cartPath}/mutations`, { method: "POST", token: buyer, body: addCart })).data.lines[0].quantity, 2);
    assert.equal((await request(`${cartPath}/mutations`, { method: "POST", token: buyer, body: addCart })).data.lines[0].quantity, 2);
    assert.deepEqual((await request(cartPath, { token: other })).data.lines, []);
    const cartKey = JSON.stringify([cartLine.productKey, [["extras", ["hot"]]]]);
    const changed = await request(`${cartPath}/mutations`, { method: "POST", token: buyer, body: { type: "setQuantity", requestId: randomUUID(), key: cartKey, quantity: 3 } });
    assert.equal(changed.data.lines[0].quantity, 3);
    assert.equal((await request(cartPath, { token: buyer })).data.lines[0].quantity, 3);
    assert.equal((await request("/api/health")).status, 200);
    assert.equal((await request("/api/v1/orders")).status, 401);
    assert.equal((await request("/api/v1/orders", { token: driver })).status, 403);
    assert.equal((await request("/api/v1/orders", { token: staff, origin: "https://unapproved.invalid" })).status, 403);
    const input = { fulfilment: "delivery", items: [{ productId: "meal", quantity: 2, optionIds: ["extra"] }],
      delivery: { address: "Examplegatan 1", contactPhone: "0000000000" } };
    const create = (body, key = "postgres-idempotency-0001") => request("/api/v1/orders", { method: "POST", token: buyer, body, key });
    assert.equal((await create({ ...input, totalOre: 1 })).status, 400);
    const created = await create(input);
    assert.equal(created.status, 201);
    assert.equal(created.data.total_ore, 32000);
    assert.equal(created.data.order_number, 3);
    assert.equal(created.data.order_source, "restaurant");
    assert.equal(created.data.payment_status, "pending");
    assert.equal((await create(input)).status, 200);
    const cashierOrder = await request("/api/v1/orders", { method: "POST", token: staff,
      body: { fulfilment: "pickup", items: [{ productId: "meal", quantity: 1, optionIds: [] }] }, key: "cashier-shared-number-0001" });
    assert.equal(cashierOrder.status, 201);
    assert.equal(cashierOrder.data.order_number, 4);
    assert.equal(cashierOrder.data.order_source, "kassasystem");
    const concurrent = await Promise.all([
      request("/api/v1/orders", { method: "POST", token: staff,
        body: { fulfilment: "pickup", items: [{ productId: "meal", quantity: 1, optionIds: [] }] }, key: "cashier-shared-number-0002" }),
      request("/api/v1/my/mock-payments", { method: "POST", token: buyer,
        body: { ...mockRequest, requestId: randomUUID() } }),
    ]);
    assert.deepEqual(concurrent.map(result => result.status).sort(), [201, 201]);
    assert.deepEqual(concurrent.map(result => result.data.order_number ?? result.data.order.order_number).sort((a, b) => a - b), [5, 6]);
    const allNumbers = (await pool.query("SELECT order_number FROM operational_orders UNION ALL SELECT order_number FROM customer_mock_orders")).rows.map(row => Number(row.order_number));
    assert.equal(new Set(allNumbers).size, allNumbers.length);
    assert.equal((await create({ ...input, items: [{ productId: "meal", quantity: 1 }] })).status, 409);
    const id = created.data.id, deliveryId = created.data.delivery.id;
    assert.equal((await request(`/api/v1/orders/${id}`, { token: other })).status, 403);
    assert.equal((await request(`/api/v1/orders/${id}/accept`, { method: "POST", token: buyer, body: { preparationMinutes: 5 } })).status, 403);
    const accepted = await request(`/api/v1/orders/${id}/accept`, { method: "POST", token: staff, body: { preparationMinutes: 5 } });
    assert.equal(accepted.data.status, "preparing");
    assert.equal(new Date(accepted.data.preparation_ends_at).getTime() - new Date(accepted.data.accepted_at).getTime(), 300000);
    assert.equal((await request(`/api/v1/orders/${id}/complete`, { method: "POST", token: staff })).status, 409);
    assert.equal((await request(`/api/v1/orders/${id}/ready`, { method: "POST", token: staff })).data.status, "ready");
    assert.equal((await request(`/api/v1/orders/${id}/assign-driver`, { method: "POST", token: staff, body: { driverAccountId: driverId } })).status, 200);
    assert.equal((await request("/api/v1/my/deliveries", { token: driver })).data.deliveries[0].id, deliveryId);
    assert.equal((await request(`/api/v1/deliveries/${deliveryId}/pickup`, { method: "POST", token: driver })).data.status, "picked");
    assert.equal((await request(`/api/v1/deliveries/${deliveryId}/en-route`, { method: "POST", token: driver })).data.status, "en_route");
    assert.equal((await request(`/api/v1/deliveries/${deliveryId}/deliver`, { method: "POST", token: driver })).data.status, "delivered");
    assert.equal((await request(`/api/v1/deliveries/${deliveryId}/deliver`, { method: "POST", token: driver })).status, 409);
    assert.equal((await request("/api/v1/analytics/sales", { token: manager })).data.sales_ore, 0);
    assert.equal((await request("/api/v1/payments/confirm", { method: "POST", token: buyer, body: { orderId: id } })).status, 404);
    await pool.query("UPDATE operational_payments SET status='paid' WHERE order_id=$1", [id]);
    await pool.query("UPDATE operational_products SET price_ore=1 WHERE id='meal'");
    const sales = (await request("/api/v1/analytics/sales", { token: manager })).data;
    assert.equal(sales.orders, 1); assert.equal(sales.sales_ore, 32000);
    assert.equal(sales.products[0].quantity, 2);
    await new Promise(resolve => server.close(resolve)); server = null;
    await pool.end(); pool = null;
    const reopened = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 1 });
    assert.equal((await reopened.query("SELECT status FROM operational_orders WHERE id=$1", [id])).rows[0].status, "delivered");
    await reopened.end();
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
