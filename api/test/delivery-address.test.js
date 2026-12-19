import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createPostgresApp } from "../postgres-server.js";

test("customer delivery addresses are owned, validated and omit temporary notes", async () => {
  const rows = new Map();
  const hash = value => createHash("sha256").update(value).digest("hex");
  const actors = new Map([
    [hash("a".repeat(64)), { id: 1, email: "first@example.invalid", role: "customer" }],
    [hash("b".repeat(64)), { id: 2, email: "second@example.invalid", role: "customer" }],
    [hash("c".repeat(64)), { id: 3, email: "staff@example.invalid", role: "staff" }],
  ]);
  const pool = { query: async (sql, params = []) => {
    if (sql.includes("FROM operational_sessions")) return { rows: actors.has(params[0]) ? [actors.get(params[0])] : [] };
    if (sql.includes("INSERT INTO customer_delivery_addresses")) {
      const [id, street, postalCode, city, apartment, floor, locationType, handoff] = params;
      const row = { street, postalCode, city, apartment, floor, locationType, handoff };
      rows.set(id, row);
      return { rows: [row] };
    }
    if (sql.includes("DELETE FROM customer_delivery_addresses")) { rows.delete(params[0]); return { rows: [] }; }
    if (sql.includes("FROM customer_delivery_addresses")) return { rows: rows.has(params[0]) ? [rows.get(params[0])] : [] };
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const app = createPostgresApp(pool, { origins: ["http://localhost:5173"] });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const request = async (path, actor, method = "GET", body) => {
    const response = await fetch(base + path, { method, headers: { origin: "http://localhost:5173", authorization: actor ? `Bearer ${actor.repeat(64)}` : "", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  };
  try {
    const address = { street: "Testgatan 1", postalCode: "123 45", city: "Stockholm", apartment: "2", floor: "1", locationType: "apartment", handoff: "customer" };
    assert.equal((await request("/my/delivery-address", "a", "PUT", { ...address, entranceCode: "1234" })).status, 400);
    assert.equal((await request("/my/delivery-address", "a", "PUT", address)).status, 200);
    assert.equal((await request("/my/delivery-address", "a")).data.address.street, address.street);
    assert.equal((await request("/my/delivery-address", "b")).data.address, null);
    assert.equal((await request("/my/delivery-address", "c")).status, 403);
    assert.equal((await request("/my/delivery-address", null)).status, 401);
    assert.equal((await request("/my/delivery-address", "a", "DELETE")).status, 204);
    assert.equal((await request("/my/delivery-address", "a")).data.address, null);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("reverse geocoding requires a configured provider and returns only a Swedish street address", async () => {
  const hash = value => createHash("sha256").update(value).digest("hex");
  let calls = 0;
  const pool = { query: async (sql, params = []) => sql.includes("FROM operational_sessions") && params[0] === hash("a".repeat(64))
    ? { rows: [{ id: 1, email: "first@example.invalid", role: "customer" }] } : { rows: [] } };
  const app = createPostgresApp(pool, { origins: ["http://localhost:5173"], geoapifyKey: "test-key", reverseGeocode: async () => {
    calls++;
    return { ok: true, json: async () => ({ results: [{ country_code: "se", street: "Testgatan", housenumber: "1", postcode: "12345", city: "Stockholm" }] }) };
  } });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/v1/my/reverse-geocode`;
    const send = async body => {
      const response = await fetch(url, { method: "POST", headers: { origin: "http://localhost:5173", authorization: `Bearer ${"a".repeat(64)}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    };
    assert.equal((await send({ latitude: 200, longitude: 18 })).status, 400);
    assert.equal(calls, 0);
    assert.deepEqual((await send({ latitude: 59.3, longitude: 18 })).data, { street: "Testgatan 1", postalCode: "12345", city: "Stockholm" });
    assert.equal(calls, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
