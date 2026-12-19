import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createPostgresApp } from "../postgres-server.js";

test("mock payments are isolated, allowlisted and idempotent", async () => {
  const saved = new Map();
  const buyerHash = createHash("sha256").update("a".repeat(64)).digest("hex");
  const pool = { query: async (sql, params = []) => {
    if (sql.includes("FROM operational_sessions")) {
      const email = params[0] === buyerHash ? "buyer@test.invalid" : "other@test.invalid";
      return { rows: email ? [{ id: email.startsWith("buyer") ? 1 : 2, email, role: "customer" }] : [] };
    }
    if (sql.includes("INSERT INTO customer_mock_orders")) {
      const [id, accountId, requestId, reference, method, fulfilment, lines, total] = params;
      const key = `${accountId}:${requestId}`;
      if (saved.has(key)) return { rows: [] };
      const order = { reference, payment_method: method, fulfilment, lines: JSON.parse(lines), total_ore: total, created_at: new Date().toISOString() };
      saved.set(key, order);
      return { rows: [order] };
    }
    if (sql.includes("FROM customer_mock_orders") && sql.includes("request_id=$2")) return { rows: [saved.get(`${params[0]}:${params[1]}`)] };
    if (sql.includes("FROM customer_mock_orders")) return { rows: [...saved.entries()].filter(([key]) => key.startsWith(`${params[0]}:`)).map(([, order]) => order) };
    throw new Error("Unexpected query");
  } };
  const app = createPostgresApp(pool, { origins: ["http://localhost:5173"], mockPaymentEmails: ["buyer@test.invalid"] });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const request = async (path, token, body) => {
    const response = await fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { origin: "http://localhost:5173", authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  try {
    const buyer = "a".repeat(64), other = "b".repeat(64);
    assert.deepEqual((await request("/my/mock-payments/access", buyer)).data, { enabled: true });
    assert.deepEqual((await request("/my/mock-payments/access", other)).data, { enabled: false });
    const body = { requestId: randomUUID(), method: "visa", fulfilment: "pickup", lines: [{ productKey: "demo:meal", name: "Meal", quantity: 2, unitPriceOre: 10000, options: [], selections: {} }] };
    assert.equal((await request("/my/mock-payments", other, body)).status, 403);
    assert.equal((await request("/my/mock-orders", other)).status, 403);
    assert.equal((await request("/my/mock-payments", buyer, { ...body, cvc: "000" })).status, 400);
    const first = await request("/my/mock-payments", buyer, body);
    assert.equal(first.status, 201);
    assert.equal(first.data.order.total_ore, 20000);
    const repeat = await request("/my/mock-payments", buyer, body);
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.order.reference, first.data.order.reference);
    assert.equal((await request("/my/mock-orders", buyer)).data.orders.length, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
