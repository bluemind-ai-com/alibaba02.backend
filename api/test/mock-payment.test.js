import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createPostgresApp } from "../postgres-server.js";

test("test orders stay isolated and move once through preparation to delivery", async () => {
  const saved = new Map();
  const byRequest = new Map();
  const token = letter => letter.repeat(64);
  const hash = value => createHash("sha256").update(value).digest("hex");
  const actors = new Map([
    [hash(token("a")), { id: 1, email: "buyer@test.invalid", role: "customer" }],
    [hash(token("b")), { id: 2, email: "other@test.invalid", role: "customer" }],
    [hash(token("c")), { id: 3, email: "staff@test.invalid", role: "staff" }],
    [hash(token("d")), { id: 4, email: "driver@test.invalid", role: "driver" }],
  ]);
  const query = async (sql, params = []) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("FROM operational_sessions")) return { rows: actors.has(params[0]) ? [actors.get(params[0])] : [] };
    if (sql.includes("INSERT INTO customer_mock_orders")) {
      const [id, accountId, requestId, reference, paymentMethod, fulfilment, lines, totalOre, delivery] = params;
      const key = `${accountId}:${requestId}`;
      if (byRequest.has(key)) return { rows: [] };
      const order = { id, account_id: accountId, reference, order_number: saved.size + 1, order_source: "restaurant", payment_method: paymentMethod, fulfilment, lines: JSON.parse(lines), total_ore: totalOre, delivery: delivery ? JSON.parse(delivery) : null, status: "new", created_at: new Date().toISOString(), customer_name: "Buyer", customer_email: "buyer@test.invalid" };
      saved.set(id, order); byRequest.set(key, id);
      return { rows: [{ id }] };
    }
    if (sql.includes("INSERT INTO customer_mock_order_events")) return { rows: [] };
    if (sql.includes("FROM operational_accounts WHERE role='driver'")) return { rows: [{ id: 4 }] };
    if (sql.includes("WHERE account_id=$1 AND request_id=$2")) return { rows: byRequest.has(`${params[0]}:${params[1]}`) ? [{ id: byRequest.get(`${params[0]}:${params[1]}`) }] : [] };
    if (sql.includes("UPDATE customer_mock_orders SET status='preparing'")) {
      Object.assign(saved.get(params[0]), { status: "preparing", preparation_minutes: params[1], accepted_at: new Date().toISOString(), preparation_ends_at: new Date(Date.now() + params[1] * 60000).toISOString() });
      return { rows: [] };
    }
    if (sql.includes("UPDATE customer_mock_orders SET status='ready'")) { Object.assign(saved.get(params[0]), { status: "ready", ready_at: new Date().toISOString(), assigned_driver_account_id: params[1] }); return { rows: [] }; }
    if (sql.includes("UPDATE customer_mock_orders SET status=$2")) { Object.assign(saved.get(params[0]), { status: params[1] }); return { rows: [] }; }
    if (sql.includes("assigned_driver_account_id=$2")) return { rows: saved.get(params[0])?.assigned_driver_account_id === params[1] ? [saved.get(params[0])] : [] };
    if (sql.includes("FROM customer_mock_orders") && sql.includes("WHERE id=$1")) return { rows: saved.has(params[0]) ? [saved.get(params[0])] : [] };
    if (sql.includes("FROM customer_mock_orders") && sql.includes("WHERE account_id=$1")) return { rows: [...saved.values()].filter(order => order.account_id === params[0]) };
    if (sql.includes("FROM customer_mock_orders") && sql.includes("m.fulfilment='delivery'")) return { rows: [...saved.values()].filter(order => order.fulfilment === "delivery" && order.assigned_driver_account_id === params[0] && ["ready", "picked", "en_route", "delivered"].includes(order.status)) };
    if (sql.includes("FROM customer_mock_orders")) return { rows: [...saved.values()] };
    throw new Error(`Unexpected query: ${sql}`);
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const app = createPostgresApp(pool, { origins: ["http://localhost:5173"], mockPaymentEmails: ["staff@test.invalid", "driver@test.invalid"], prelaunchMockCheckout: true });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const request = async (path, actor, body) => {
    const response = await fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { origin: "http://localhost:5173", authorization: `Bearer ${token(actor)}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  try {
    assert.deepEqual((await request("/my/mock-payments/access", "a")).data, { enabled: true });
    assert.deepEqual((await request("/my/mock-payments/access", "b")).data, { enabled: true });
    const body = { requestId: randomUUID(), method: "visa", fulfilment: "delivery", delivery: { address: "Testgatan 1, Stockholm" }, lines: [{ productKey: "demo:meal", name: "Meal", quantity: 2, unitPriceOre: 10000, options: [], selections: {} }] };
    assert.equal((await request("/my/mock-payments", "b", body)).status, 201);
    assert.equal((await request("/my/mock-payments", "a", { ...body, cvc: "000" })).status, 400);
    assert.equal((await request("/my/mock-payments", "a", { ...body, delivery: undefined })).status, 400);
    const created = await request("/my/mock-payments", "a", body);
    assert.equal(created.status, 201);
    assert.equal(created.data.order.total_ore, 20000);
    const retry = await request("/my/mock-payments", "a", body);
    assert.equal(retry.data.order.id, created.data.order.id);
    assert.equal(retry.data.order.order_number, created.data.order.order_number);
    assert.equal(saved.size, 2);
    assert.equal((await request("/test/deliveries", "d")).data.deliveries.length, 0);
    assert.equal((await request("/test/orders", "d")).status, 403);
    assert.equal((await request("/test/orders", "c")).data.orders.length, 2);
    const id = created.data.order.id;
    assert.equal((await request(`/test/orders/${id}/ready`, "c", {})).status, 409);
    assert.equal((await request(`/test/orders/${id}/accept`, "c", { minutes: 25 })).data.status, "preparing");
    assert.equal((await request(`/test/orders/${id}/accept`, "c", { minutes: 25 })).status, 409);
    assert.equal((await request(`/test/orders/${id}/ready`, "c", {})).data.status, "ready");
    assert.equal((await request(`/test/deliveries`, "d")).data.deliveries[0].reference, created.data.order.reference);
    assert.equal((await request(`/test/deliveries/${id}/status`, "c", { status: "picked" })).status, 403);
    assert.equal((await request(`/test/deliveries/${id}/status`, "d", { status: "delivered" })).status, 409);
    for (const status of ["picked", "en_route", "delivered"]) assert.equal((await request(`/test/deliveries/${id}/status`, "d", { status })).data.order.status, status);
    assert.equal((await request(`/test/deliveries/${id}/status`, "d", { status: "delivered" })).status, 409);
    assert.equal((await request("/my/mock-orders", "a")).data.orders.length, 1);
    assert.equal((await request("/my/mock-orders", "b")).data.orders.length, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
