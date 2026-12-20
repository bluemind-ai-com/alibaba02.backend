import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresApp } from "../postgres-server.js";
import { createMessagingSocketHub } from "../messaging-socket.js";
import WebSocket from "ws";

const sha = value => createHash("sha256").update(value).digest("hex");

test("order conversations persist, isolate customers, and revoke former drivers", async () => {
  const db = new PGlite();
  const query = (sql, args = []) => db.query(sql, args);
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const origin = "http://localhost:5173";
  const pushedAccounts = [];
  const push = { publicKey: "test-key", endpointHash: sha, send: async accountId => { pushedAccounts.push(accountId); } };
  const tokens = ["a", "b", "c", "d", "e"].map(x => x.repeat(64));
  const orderId = randomUUID();
  let server;
  const hub = createMessagingSocketHub(pool, [origin]);
  try {
    await db.exec(`CREATE TABLE operational_accounts (id bigint PRIMARY KEY,email text NOT NULL,role text NOT NULL,active boolean NOT NULL DEFAULT true);
      CREATE TABLE operational_sessions (token_hash text PRIMARY KEY,account_id bigint NOT NULL,expires_at timestamptz NOT NULL);
      CREATE TABLE customer_mock_orders (id uuid PRIMARY KEY,account_id bigint NOT NULL,assigned_driver_account_id bigint,status text NOT NULL,fulfilment text NOT NULL,order_number bigint NOT NULL);
      CREATE TABLE operational_orders (id uuid PRIMARY KEY,customer_id bigint,status text NOT NULL,fulfilment text NOT NULL,order_number bigint NOT NULL);
      CREATE TABLE customer_profiles (id bigint PRIMARY KEY,account_id bigint NOT NULL,display_name text NOT NULL DEFAULT 'Customer');
      CREATE TABLE employee_profiles (id bigint PRIMARY KEY,account_id bigint NOT NULL,display_name text NOT NULL);
      CREATE TABLE operational_deliveries (order_id uuid PRIMARY KEY,driver_account_id bigint);`);
    await db.exec(await readFile(new URL("../postgres/015_messaging.sql", import.meta.url), "utf8"));
    for (const [index, role] of ["customer", "customer", "staff", "driver", "driver"].entries()) {
      await query("INSERT INTO operational_accounts(id,email,role) VALUES($1,$2,$3)", [index + 1, `${role}${index}@test.invalid`, role]);
      await query("INSERT INTO operational_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [sha(tokens[index]), index + 1]);
    }
    await query("INSERT INTO customer_mock_orders(id,account_id,assigned_driver_account_id,status,fulfilment,order_number) VALUES($1,1,4,'ready','delivery',31)", [orderId]);
    server = createPostgresApp(pool, { origins: [origin], prelaunchMockCheckout: true, mockPaymentEmails: ["staff2@test.invalid", "driver3@test.invalid", "driver4@test.invalid"], messagingHub: hub, messagingPush: push }).listen(0, "127.0.0.1");
    hub.attach(server);
    await new Promise(resolve => server.once("listening", resolve));
    const request = async (path, actor, method = "GET", body) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
        method, headers: { origin, authorization: `Bearer ${tokens[actor]}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, data: await response.json() };
    };
    const opened = await request(`/messages/orders/mock/${orderId}/restaurant`, 0, "POST", {});
    assert.equal(opened.status, 200);
    const chatId = opened.data.conversation.id;
    assert.equal((await request(`/messages/conversations/${chatId}`, 1)).status, 403);
    assert.equal((await request(`/messages/conversations/${chatId}`, 3)).status, 403);
    const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/test", expirationTime: null, keys: { p256dh: "a".repeat(32), auth: "b".repeat(16) } };
    assert.equal((await request("/messages/push-subscriptions", 0, "POST", subscription)).status, 200);
    assert.equal((await request("/messages/push-subscriptions", 2, "POST", subscription)).status, 403);
    assert.equal((await request("/messages/push-subscriptions", 0, "POST", { ...subscription, endpoint: "https://127.0.0.1/internal" })).status, 400);
    const ticket = await request("/messages/socket-ticket", 0, "POST", {});
    assert.equal(ticket.status, 200);
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/v1/messages/socket`, `alibaba-msg-${ticket.data.ticket}`, { origin });
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const pushed = new Promise((resolve, reject) => { ws.on("message", data => { const event = JSON.parse(String(data)); if (event.type === "message") resolve(event); }); ws.once("error", reject); });
    const input = { clientMessageId: randomUUID(), body: "Hej!" };
    assert.equal((await request(`/messages/conversations/${chatId}/messages`, 2, "POST", input)).status, 201);
    assert.equal((await pushed).conversationId, chatId);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pushedAccounts, [1]);
    assert.equal((await request(`/messages/conversations/${chatId}/messages`, 2, "POST", input)).status, 200);
    assert.equal((await request("/messages/unread", 0)).data.count, 1);
    assert.equal((await request("/messages/conversations", 0)).data.conversations[0].order_number, 31);
    const listed = await request(`/messages/conversations/${chatId}`, 0);
    assert.equal(listed.data.messages.length, 1);
    const messageId = listed.data.messages[0].id;
    assert.equal((await request(`/messages/conversations/${chatId}/read`, 0, "POST", { messageId: messageId + 100 })).status, 404);
    assert.equal((await request(`/messages/conversations/${chatId}/read`, 0, "POST", { messageId })).status, 200);
    ws.close();
    assert.equal((await request("/messages/unread", 0)).data.count, 0);
    const delivery = await request(`/messages/orders/mock/${orderId}/driver`, 3, "POST", {});
    assert.equal(delivery.status, 200);
    assert.equal((await request(`/messages/conversations/${delivery.data.conversation.id}`, 4)).status, 403);
    await query("UPDATE customer_mock_orders SET assigned_driver_account_id=5 WHERE id=$1", [orderId]);
    assert.equal((await request(`/messages/conversations/${delivery.data.conversation.id}`, 3)).status, 403);
    assert.equal((await request(`/messages/conversations/${delivery.data.conversation.id}`, 4)).status, 200);
    await query("UPDATE customer_mock_orders SET status='delivered' WHERE id=$1", [orderId]);
    assert.equal((await request(`/messages/conversations/${delivery.data.conversation.id}/messages`, 4, "POST", { clientMessageId: randomUUID(), body: "Hej" })).status, 409);
  } finally {
    hub.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
