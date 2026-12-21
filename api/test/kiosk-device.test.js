import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresApp, migrate } from "../postgres-server.js";

test("enrolled kiosk authenticates without customer login and can be revoked", async () => {
  const db = new PGlite();
  let server;
  try {
    const client = { query: (sql, params) => /;\s*\S/.test(sql) ? db.exec(sql) : db.query(sql, params), release() {} };
    await migrate({ connect: async () => client });
    const token = "d".repeat(64);
    const account = (await db.query("INSERT INTO operational_accounts(email,password_hash,role) VALUES('manager@test.invalid','hash','manager') RETURNING id")).rows[0];
    await db.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [createHash("sha256").update(token).digest("hex"), account.id]);
    const pool = { query: (...args) => db.query(...args), connect: async () => client };
    server = createPostgresApp(pool, { origins: ["https://kiosk.test"], kioskOrigin: "https://kiosk.test",
      mockPaymentEmails: ["manager@test.invalid"] }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/kiosk`;
    const enroll = await fetch(`${base}/devices`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "TRITON POS" }) });
    assert.equal(enroll.status, 201);
    const device = await enroll.json();
    assert.match(device.secret, /^[a-f0-9]{64}$/);
    const headers = { "x-kiosk-id": device.id, "x-kiosk-secret": device.secret, "Content-Type": "application/json" };
    assert.equal((await fetch(`${base}/device/status`, { headers: { ...headers, "x-kiosk-secret": "a".repeat(64) } })).status, 401);
    assert.equal((await fetch(`${base}/device/status`, { headers: { ...headers, Origin: "https://kiosk.test" } })).status, 403);
    assert.equal((await fetch(`${base}/device/status`, { headers })).status, 200);
    const input = { requestId: randomUUID(), method: "card", fulfilment: "pickup",
      items: [{ productId: "falafel-wrap", quantity: 2, optionIds: [] }] };
    const send = body => fetch(`${base}/device/test-orders`, { method: "POST", headers, body: JSON.stringify(body) });
    const first = await send(input);
    assert.equal(first.status, 201);
    const order = (await first.json()).order;
    assert.equal(order.total_ore, 10_000);
    assert.equal(order.demoOnly, true);
    assert.equal((await (await send(input)).json()).order.id, order.id);
    assert.equal((await send({ ...input, items: [{ ...input.items[0], quantity: 3 }] })).status, 409);
    const receipt = await fetch(`${base}/device/test-orders/${order.id}/receipt.png`, { headers });
    assert.equal(receipt.status, 200);
    assert.equal(receipt.headers.get("content-type"), "image/png");
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM customer_mock_orders")).rows[0].n), 1);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM receipts")).rows[0].n), 0);
    const revoke = await fetch(`${base}/devices/${device.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
    assert.equal(revoke.status, 204);
    assert.equal((await fetch(`${base}/device/status`, { headers })).status, 401);
  } finally { if (server) await new Promise(resolve => server.close(resolve)); await db.close(); }
});
