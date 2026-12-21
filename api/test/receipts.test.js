import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { calculateReceipt } from "../receipt-calculation.js";
import { makeTrainingReceiptPdf } from "../receipt-pdf.js";
import { createPostgresApp, migrate } from "../postgres-server.js";

const sample = [
  { name: "Falafel rulle", quantity: 2, unitPriceOre: 5000, discountOre: 1000, vatBasisPoints: 600 },
  { name: "Restaurangtjänst", quantity: 1, unitPriceOre: 11200, vatBasisPoints: 1200 },
  { name: "Övrig tjänst", quantity: 1, unitPriceOre: 12500, vatBasisPoints: 2500 },
];

test("integer-öre receipt totals reconcile by VAT rate", () => {
  const result = calculateReceipt(sample);
  assert.equal(result.totalOre, 32700);
  assert.equal(result.discountOre, 1000);
  assert.deepEqual(result.tax.map(x => x.vatOre), [509, 1200, 2500]);
  assert.equal(result.vatOre, 4209);
  assert.equal(result.tax.reduce((n, x) => n + x.grossOre, 0), result.totalOre);
  assert.throws(() => calculateReceipt([{ ...sample[0], vatBasisPoints: 0 }]));
  assert.throws(() => calculateReceipt([{ ...sample[0], discountOre: 10_001 }]));
});

test("80mm training PDF is visibly marked and generated without a database", async () => {
  const pdf = await makeTrainingReceiptPdf({ lines: sample, method: "swish", fulfilment: "pickup", at: new Date("2026-12-21T12:00:00Z") });
  assert.ok(pdf.subarray(0, 4).equals(Buffer.from("%PDF")));
  assert.ok(pdf.length > 2000);
  assert.match(pdf.toString("latin1"), /MediaBox \[0 0 226\.77/);
});

test("receipt tables migrate with official issuance off and immutable final records", async () => {
  const db = new PGlite();
  let server;
  try {
    const client = { query: (sql, params) => /;\s*\S/.test(sql) ? db.exec(sql) : db.query(sql, params), release() {} };
    await migrate({ connect: async () => client });
    const settings = (await db.query("INSERT INTO receipt_merchant_settings(restaurant_id) VALUES('alibaba') RETURNING live_issuance_enabled")).rows[0];
    assert.equal(settings.live_issuance_enabled, false);
    await assert.rejects(() => db.query("UPDATE receipt_merchant_settings SET live_issuance_enabled=true WHERE restaurant_id='alibaba'"));
    const tables = (await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'receipt%' ORDER BY tablename")).rows.map(x => x.tablename);
    assert.deepEqual(tables, ["receipt_audit", "receipt_items", "receipt_merchant_settings", "receipts"]);
    const tokens = { manager: "a".repeat(64), customer: "b".repeat(64) };
    for (const [role, token] of Object.entries(tokens)) {
      const account = (await db.query("INSERT INTO operational_accounts(email,password_hash,role) VALUES($1,'hash',$2) RETURNING id", [`${role}@test.invalid`, role])).rows[0];
      await db.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), account.id]);
    }
    const pool = { query: (...args) => db.query(...args), connect: async () => client };
    server = createPostgresApp(pool, { origins: ["https://kiosk.test"] }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const get = (path, role) => fetch(base + path, { headers: role ? { Authorization: `Bearer ${tokens[role]}` } : {} });
    assert.equal((await get("/receipts/status")).status, 401);
    assert.equal((await get("/receipts/status", "customer")).status, 403);
    const status = await (await get("/receipts/status", "manager")).json();
    assert.equal(status.liveIssuanceEnabled, false);
    assert.deepEqual((await (await get("/receipts", "manager")).json()).receipts, []);
    const payload = JSON.stringify({ fulfilment: "pickup", method: "swish", lines: sample });
    const headers = { Authorization: `Bearer ${tokens.manager}`, "Content-Type": "application/json" };
    assert.equal((await fetch(base + "/receipts/training-preview", { method: "POST", headers: { ...headers, Origin: "https://bad.test" }, body: payload })).status, 403);
    const preview = await fetch(base + "/receipts/training-preview", { method: "POST", headers: { ...headers, Origin: "https://kiosk.test" }, body: payload });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "application/pdf");
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM receipts")).rows[0].n), 0);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM financial_events")).rows[0].n), 0);
  } finally { if (server) await new Promise(resolve => server.close(resolve)); await db.close(); }
});
