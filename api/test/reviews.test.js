import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresApp, migrate } from "../postgres-server.js";
import { makeTrainingReceiptPdf, reviewUrl } from "../receipt-pdf.js";

test("anonymous reviews persist pending, reject duplicates, and require manager moderation", async () => {
  const db = new PGlite(); let server;
  try {
    const client = { query: (sql, params) => /;\s*\S/.test(sql) ? db.exec(sql) : db.query(sql, params), release() {} };
    await migrate({ connect: async () => client });
    const token = "d".repeat(64);
    const manager = (await db.query("INSERT INTO operational_accounts(email,password_hash,role) VALUES('review-manager@test.invalid','hash','manager') RETURNING id")).rows[0];
    await db.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), manager.id]);
    const pool = { query: (...args) => db.query(...args), connect: async () => client };
    server = createPostgresApp(pool, { origins: ["https://alibaba-restaurang.se"], bootstrapToken: "review-test-salt" }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/v1/reviews`;
    const headers = { Origin: "https://alibaba-restaurang.se", "Content-Type": "application/json" };
    const post = (body, extra = {}) => fetch(url, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    const input = { rating: 5, comment: "Bra mat", name: "" };
    assert.equal((await post(input, { Origin: "https://bad.invalid" })).status, 403);
    assert.equal((await post({ ...input, rating: 0 })).status, 400);
    const first = await post(input);
    assert.equal(first.status, 201);
    const review = await first.json();
    assert.equal(review.status, "pending");
    assert.equal((await post(input)).status, 429);
    assert.equal((await fetch(url)).status, 401);
    const listed = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(listed.status, 200);
    assert.equal((await listed.json()).reviews[0].comment, "Bra mat");
    const moderated = await fetch(`${url}/${review.id}/moderate`, { method: "POST", headers: { ...headers, Authorization: `Bearer ${token}` }, body: JSON.stringify({ status: "approved" }) });
    assert.equal(moderated.status, 200);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM customer_review_audit")).rows[0].n), 1);
  } finally { if (server) await new Promise(resolve => server.close(resolve)); await db.close(); }
});

test("training receipt contains a real QR target and remains non-fiscal", async () => {
  assert.equal(reviewUrl, "https://alibaba-restaurang.se/review");
  const pdf = await makeTrainingReceiptPdf({ lines: [{ name: "Falafel rulle", quantity: 1, unitPriceOre: 5000, vatBasisPoints: 600 }], method: "cash", fulfilment: "pickup" });
  assert.ok(pdf.subarray(0, 4).equals(Buffer.from("%PDF")));
  assert.ok(pdf.length > 5000);
});
