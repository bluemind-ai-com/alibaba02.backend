import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresApp } from "../postgres-server.js";

test("customer profile and complaint routes enforce ownership and persist only successful writes", async () => {
  const profile = { email: "customer@test.invalid", display_name: "Customer", phone: null };
  const complaints = [];
  const query = async (sql, params = []) => {
    if (sql.includes("FROM operational_sessions")) return { rows: params[0] ? [{ id: 1, email: profile.email, role: "customer" }] : [] };
    if (sql.startsWith("SELECT a.email,c.display_name")) return { rows: [{ ...profile }] };
    if (sql.includes("UPDATE customer_profiles")) {
      profile.display_name = params[1]; profile.phone = params[2];
      return { rows: [{ display_name: profile.display_name, phone: profile.phone }] };
    }
    if (sql.includes("SELECT o.id FROM operational_orders")) return { rows: params[0] === 42 ? [{ id: "00000000-0000-4000-8000-000000000042" }] : [] };
    if (sql.includes("INSERT INTO customer_complaints")) {
      const row = { id: params[0], created_at: new Date().toISOString() };
      complaints.push({ ...row, accountId: params[1], orderId: params[2], details: params[4] });
      return { rows: [row] };
    }
    return { rows: [] };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const server = createPostgresApp(pool, { origins: ["http://localhost:5173"] }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const request = async (path, body, token = "a".repeat(64)) => {
    const response = await fetch(base + path, { method: "POST", headers: { origin: "http://localhost:5173", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  try {
    assert.equal((await request("/my/profile", { displayName: "New Name", phone: "070 123 4567" }, "")).status, 401);
    assert.equal((await request("/my/profile", { displayName: "", phone: "bad" })).status, 400);
    assert.equal((await request("/my/profile", { displayName: "New Name", phone: "070 123 4567" })).status, 200);
    assert.equal(profile.display_name, "New Name");
    assert.equal(profile.phone, "070 123 4567");
    assert.equal((await request("/my/complaints", { category: "order", orderNumber: 99, details: "A valid complaint" })).status, 400);
    assert.equal(complaints.length, 0);
    for (const category of ["complaint", "suggestion", "praise", "other"]) {
      assert.equal((await request("/my/complaints", { category, ...(category === "complaint" ? { orderNumber: 42 } : {}), details: "A valid feedback message" })).status, 201);
    }
    assert.equal(complaints.length, 4);
    assert.equal(complaints[0].accountId, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
