import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { createPostgresApp, migrate } from "../postgres-server.js";

test("customer refresh rotates while manager sessions remain unchanged", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const admin = new Pool({ connectionString });
  let pool, server;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    await migrate(pool);
    const bootstrapToken = randomBytes(32).toString("hex");
    server = createPostgresApp(pool, { origins: ["http://localhost:5173"], bootstrapToken }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const request = async (path, { method = "GET", body, token, cookie, origin = "http://localhost:5173", json = true } = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
        method, headers: { origin, ...(json ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookie ? { cookie } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, data: await response.json(), cookie: response.headers.get("set-cookie") };
    };
    const password = "A-long-password-1234";
    assert.equal((await request("/auth/bootstrap", { method: "POST", body: { token: bootstrapToken, email: "manager@test.invalid", password } })).status, 201);
    const manager = await request("/auth/login", { method: "POST", body: { email: "manager@test.invalid", password } });
    assert.equal(manager.data.expiresInSeconds, 28800);
    assert.equal(manager.cookie, null);
    const customer = await request("/auth/register", { method: "POST", body: { email: "customer@test.invalid", password, displayName: "Customer" } });
    assert.equal(customer.status, 201);
    assert.equal(customer.data.expiresInSeconds, 900);
    assert.match(customer.cookie, /^__Host-alibaba_refresh=[a-f0-9]{64};/);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) assert.match(customer.cookie, new RegExp(flag, "i"));
    const legacyToken = randomBytes(32).toString("hex");
    await pool.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '8 hours')",
      [createHash("sha256").update(legacyToken).digest("hex"), customer.data.user.id]);
    const upgraded = await request("/auth/refresh", { method: "POST", token: legacyToken });
    assert.equal(upgraded.status, 200);
    assert.match(upgraded.cookie, /^__Host-alibaba_refresh=/);
    assert.equal((await request("/auth/refresh", { method: "POST", token: legacyToken })).status, 401);
    const originalCookie = customer.cookie.split(";")[0];
    const rotated = await request("/auth/refresh", { method: "POST", cookie: originalCookie });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.data.token, customer.data.token);
    assert.notEqual(rotated.cookie.split(";")[0], originalCookie);
    assert.equal((await request("/auth/me", { token: customer.data.token })).status, 401);
    const stale = await request("/auth/refresh", { method: "POST", cookie: originalCookie });
    assert.equal(stale.status, 409);
    assert.equal(stale.cookie, null);
    assert.equal((await request("/auth/me", { token: rotated.data.token })).status, 200);
    assert.equal((await request("/auth/refresh", { method: "POST", cookie: rotated.cookie.split(";")[0], json: false })).status, 403);
    assert.equal((await request("/auth/refresh", { method: "POST", cookie: rotated.cookie.split(";")[0], origin: "https://evil.invalid" })).status, 403);
    await pool.query("UPDATE operational_sessions SET previous_refresh_at=now()-interval '11 seconds' WHERE token_hash=$1", [createHash("sha256").update(rotated.data.token).digest("hex")]);
    assert.equal((await request("/auth/refresh", { method: "POST", cookie: originalCookie })).status, 401);
    assert.equal((await request("/auth/refresh", { method: "POST", cookie: rotated.cookie.split(";")[0] })).status, 401);
    const fresh = await request("/auth/login", { method: "POST", body: { email: "customer@test.invalid", password } });
    const loggedOut = await request("/auth/logout", { method: "POST", token: fresh.data.token });
    assert.equal(loggedOut.status, 200);
    assert.match(loggedOut.cookie, /Expires=Thu, 01 Jan 1970/i);
    assert.equal((await request("/auth/refresh", { method: "POST", cookie: fresh.cookie.split(";")[0] })).status, 401);
    assert.equal((await request("/auth/me", { token: manager.data.token })).status, 200);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
