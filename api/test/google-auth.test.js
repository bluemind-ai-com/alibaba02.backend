import test from "node:test";
import assert from "node:assert/strict";
import { OAuth2Client } from "google-auth-library";
import { createPostgresApp } from "../postgres-server.js";

test("Google sign-in uses a one-time challenge, stable subject, and customer-only account", async () => {
  const challenges = new Set();
  const accounts = [];
  let nextId = 1;
  const query = async (sql, params = []) => {
    if (sql.startsWith("INSERT INTO operational_google_challenges")) challenges.add(params[0]);
    if (sql.startsWith("DELETE FROM operational_google_challenges WHERE nonce_hash")) {
      const exists = challenges.delete(params[0]);
      return { rows: exists ? [{ nonce_hash: params[0] }] : [] };
    }
    if (sql.startsWith("SELECT id,email,role,active FROM operational_accounts WHERE google_subject")) return { rows: accounts.filter(account => account.google_subject === params[0]) };
    if (sql.startsWith("SELECT 1 FROM operational_accounts WHERE email")) return { rows: accounts.some(account => account.email === params[0]) ? [{ one: 1 }] : [] };
    if (sql.startsWith("INSERT INTO operational_accounts")) {
      const account = { id: nextId++, email: params[0], role: "customer", active: true, google_subject: params[2] };
      accounts.push(account);
      return { rows: [account] };
    }
    return { rows: [] };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const app = createPostgresApp(pool, { googleClientId: "test-client.apps.googleusercontent.com" });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const post = async (path, body = {}) => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const original = OAuth2Client.prototype.verifyIdToken;
  let payload;
  OAuth2Client.prototype.verifyIdToken = async ({ idToken }) => {
    if (idToken.startsWith("forged")) throw new Error("Invalid signature");
    return { getPayload: () => payload };
  };
  try {
    const challenge = (await post("/auth/google/challenge")).data.nonce;
    payload = { iss: "https://accounts.google.com", aud: "test-client.apps.googleusercontent.com", exp: Date.now() / 1000 + 300, sub: "stable-google-sub", email: "guest@example.com", email_verified: true, nonce: challenge, name: "Guest" };
    assert.equal((await post("/auth/google", { credential: "forged".repeat(30) })).status, 401);
    payload.exp = Date.now() / 1000 - 1;
    assert.equal((await post("/auth/google", { credential: "valid".repeat(30) })).status, 401);
    payload.exp = Date.now() / 1000 + 300;
    const first = await post("/auth/google", { credential: "valid".repeat(30) });
    assert.equal(first.status, 200);
    assert.equal(first.data.user.role, "customer");
    assert.equal(accounts.length, 1);
    assert.equal((await post("/auth/google", { credential: "valid".repeat(30) })).status, 401);
    payload.nonce = (await post("/auth/google/challenge")).data.nonce;
    const again = await post("/auth/google", { credential: "valid".repeat(30) });
    assert.equal(again.status, 200);
    assert.equal(again.data.user.id, first.data.user.id);
    assert.equal(accounts.length, 1);
    payload.sub = "different-google-sub";
    payload.nonce = (await post("/auth/google/challenge")).data.nonce;
    assert.equal((await post("/auth/google", { credential: "valid".repeat(30) })).status, 409);
    assert.equal(accounts.length, 1);
  } finally {
    OAuth2Client.prototype.verifyIdToken = original;
    await new Promise(resolve => server.close(resolve));
  }
});
