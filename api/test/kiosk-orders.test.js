import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresApp, migrate } from "../postgres-server.js";

test("kiosk test order is priced, isolated, authenticated and idempotent", async () => {
  const db = new PGlite();
  let server;
  try {
    const client = { query: (sql, params) => /;\s*\S/.test(sql) ? db.exec(sql) : db.query(sql, params), release() {} };
    await migrate({ connect: async () => client });
    const token = "c".repeat(64);
    const account = (await db.query("INSERT INTO operational_accounts(email,password_hash,role) VALUES('kiosk@test.invalid','hash','staff') RETURNING id")).rows[0];
    await db.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), account.id]);
    const pool = { query: (...args) => db.query(...args), connect: async () => client };
    server = createPostgresApp(pool, { origins: ["https://kiosk.test"], kioskOrigin: "https://kiosk.test", mockPaymentEmails: ["kiosk@test.invalid"] }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/v1/kiosk/test-orders`;
    const input = { requestId: randomUUID(), method: "card", fulfilment: "pickup", items: [{ productId: "falafel-wrap", quantity: 2, optionIds: [] }] };
    const send = (body, origin = "https://kiosk.test", auth = token) => fetch(url, { method: "POST", headers: { Origin: origin,
      "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    assert.equal((await send(input, "https://kiosk.test", null)).status, 401);
    assert.equal((await send(input, "https://evil.test")).status, 403);
    const first = await send(input);
    assert.equal(first.status, 201);
    const order = (await first.json()).order;
    assert.equal(order.total_ore, 10_000);
    assert.equal(order.order_source, "kassasystem");
    assert.equal(order.customer_name, "Kassasystem");
    assert.equal(order.customer_email, null);
    assert.equal(order.demoOnly, true);
    assert.equal(order.paymentStatus, "mock_succeeded");
    assert.equal((await (await send(input)).json()).order.id, order.id);
    assert.equal((await send({ ...input, items: [{ ...input.items[0], quantity: 3 }] })).status, 409);
    const ordersUrl = url.replace("/kiosk/test-orders", "/test/orders");
    const listed = await fetch(ordersUrl, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(listed.status, 200);
    assert.equal((await listed.json()).orders[0].customer_email, null);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM customer_mock_orders")).rows[0].n), 1);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM operational_orders")).rows[0].n), 0);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM financial_events")).rows[0].n), 0);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM receipts")).rows[0].n), 0);
  } finally { if (server) await new Promise(resolve => server.close(resolve)); await db.close(); }
});
