import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import bcrypt from "bcryptjs";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresApp, migrate } from "../postgres-server.js";

test("account login throttle survives app restart and expires", async () => {
  const db = new PGlite();
  const client = { query: (sql, params) => /;\s*\S/.test(sql) ? db.exec(sql) : db.query(sql, params), release() {} };
  await migrate({ connect: async () => client });
  const pool = { query: (...args) => db.query(...args), connect: async () => client };
  const email = "login-throttle@test.invalid";
  const password = "Strong-test-password-2026";
  await db.query("INSERT INTO operational_accounts(email,password_hash,role) VALUES($1,$2,'customer')", [email, await bcrypt.hash(password, 12)]);
  const key = createHash("sha256").update(email).digest("hex");
  await db.query("INSERT INTO operational_login_throttle(account_key,failures,expires_at) VALUES($1,20,now()+interval '15 minutes')", [key]);
  const request = async () => {
    const server = createPostgresApp(pool, { origins: ["http://localhost:5173"] }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    try {
      return await fetch(`http://127.0.0.1:${server.address().port}/api/v1/auth/login`, {
        method: "POST", headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
      });
    } finally { await new Promise(resolve => server.close(resolve)); }
  };
  assert.equal((await request()).status, 429);
  await db.query("UPDATE operational_login_throttle SET expires_at=now()-interval '1 second' WHERE account_key=$1", [key]);
  assert.equal((await request()).status, 200);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM operational_login_throttle WHERE account_key=$1", [key])).rows[0].count, 0);
  await db.close();
});
