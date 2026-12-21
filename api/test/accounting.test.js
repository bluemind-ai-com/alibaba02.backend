import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { isSalesOpen, isMonthEnd, localClock } from "../accounting-time.js";
import { processAccountingQueue, runAccountingSweep, settledFinance, sendReportEmail, TEST_RECIPIENT } from "../accounting.js";
import { seedCatalog } from "../catalog.js";

const hours = Object.fromEntries(Array.from({ length: 7 }, (_, index) => [String(index + 1), { open: "09:00", close: "23:00" }]));

test("Stockholm opening gate respects 09:00, 23:00, closed dates and DST", () => {
  const settings = { weekly_hours: hours, closed_dates: ["2026-12-24"] };
  assert.equal(isSalesOpen(settings, new Date("2026-12-21T07:59:00Z")), false);
  assert.equal(isSalesOpen(settings, new Date("2026-12-21T08:00:00Z")), true);
  assert.equal(isSalesOpen(settings, new Date("2026-12-21T21:59:00Z")), true);
  assert.equal(isSalesOpen(settings, new Date("2026-12-21T22:00:00Z")), false);
  assert.equal(isSalesOpen(settings, new Date("2026-12-24T11:00:00Z")), false);
  assert.equal(localClock(new Date("2026-03-29T07:00:00Z")).minute, 540);
  assert.equal(localClock(new Date("2026-10-25T08:00:00Z")).minute, 540);
  assert.equal(isMonthEnd("2028-02-29"), true);
});

test("test email overrides official recipients and expires after ten minutes", async () => {
  const oldKey = process.env.RESEND_API_KEY;
  const oldFrom = process.env.MAIL_FROM;
  process.env.RESEND_API_KEY = "isolated-test-only";
  process.env.MAIL_FROM = "sandbox@example.invalid";
  try {
    const calls = [];
    const row = { id: "00000000-0000-4000-8000-000000000001", report_type: "daily", period_key: "2026-12-20", recipients: ["Blodan17@gmail.com", "nm.underlag@gmail.com"], pdf_data: Buffer.from("%PDF-test") };
    const http = async (_url, options) => {
      calls.push({ payload: JSON.parse(options.body), key: options.headers["Idempotency-Key"] });
      return { ok: true, json: async () => ({ id: "isolated-provider-id" }) };
    };
    const result = await sendReportEmail(row, { testMode: true, testStartedAt: new Date(), http });
    await sendReportEmail(row, { testMode: true, testStartedAt: new Date(), testRecipient: "Blodan17@gmail.com", http });
    assert.deepEqual(calls.map(call => call.payload.to[0]), [TEST_RECIPIENT, "Blodan17@gmail.com"]);
    assert.notEqual(calls[0].key, calls[1].key);
    assert.ok(calls.every(call => !call.payload.to.includes("nm.underlag@gmail.com")));
    assert.ok(calls.every(call => call.payload.from.includes("reports@mail.alibaba-restaurang.se")));
    assert.match(calls[0].payload.subject, /Testrapport/);
    assert.match(calls[0].payload.attachments[0].filename, /^TEST_/);
    assert.equal(result.id, "isolated-provider-id");
    await assert.rejects(() => sendReportEmail(row, { testMode: true, testStartedAt: new Date(Date.now() - 11 * 60_000), http: async () => { throw new Error("must not call provider"); } }), /expired/);
  } finally {
    if (oldKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = oldKey;
    if (oldFrom === undefined) delete process.env.MAIL_FROM; else process.env.MAIL_FROM = oldFrom;
  }
});

test("daily and monthly reports archive a real PDF without duplicate generation or live email", async () => {
  const db = new PGlite();
  try {
    const names = { 1:"operations",2:"google_identity",4:"customer_support",5:"customer_feedback",6:"customer_avatar",7:"customer_refresh",8:"customer_cart",9:"mock_payments",10:"mock_order_lifecycle",11:"mock_delivery",12:"mock_payment_status",13:"customer_delivery_address",14:"shared_order_numbers",15:"messaging",16:"catalog_management",17:"remove_test_catalog",18:"analytics",19:"accounting_reports" };
    for (const [version, name] of Object.entries(names)) await db.exec(await readFile(new URL(`../postgres/${version.padStart(3,"0")}_${name}.sql`, import.meta.url), "utf8"));
    await seedCatalog(db);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM operational_products")).rows[0].n), 70);
    await db.query("UPDATE restaurant_reporting_settings SET reporting_started_on='2026-12-31' WHERE restaurant_id='alibaba'");
    await runAccountingSweep(db, new Date("2026-12-31T22:00:00Z"));
    let rows = (await db.query("SELECT * FROM accounting_reports ORDER BY report_type")).rows;
    assert.equal(rows.length, 2);
    assert.ok(rows.every(x => x.status === "ready" && x.pdf_data?.length > 1000));
    assert.ok(rows.every(x => Buffer.from(x.pdf_data).subarray(0, 4).toString() === "%PDF"));
    assert.ok(rows.every(x => (Buffer.from(x.pdf_data).toString("latin1").match(/\/Type \/Page\b/g) ?? []).length >= 2));
    await runAccountingSweep(db, new Date("2026-12-31T22:00:00Z"));
    rows = (await db.query("SELECT * FROM accounting_reports")).rows;
    assert.equal(rows.length, 2);
    assert.ok(rows.every(x => x.email_status === "disabled"));
    await db.query(`INSERT INTO operational_orders(id,status,fulfilment,total_ore,order_source,created_at)
      VALUES('00000000-0000-4000-8000-000000000101','completed','pickup',10000,'restaurant','2026-12-31T12:00:00Z')`);
    await db.query(`INSERT INTO operational_payments(id,order_id,status,amount_ore) VALUES('00000000-0000-4000-8000-000000000102','00000000-0000-4000-8000-000000000101','paid',10000)`);
    await db.query(`INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,confirmed_at)
      VALUES('00000000-0000-4000-8000-000000000103','late-capture','00000000-0000-4000-8000-000000000101','00000000-0000-4000-8000-000000000102','capture','confirmed',10000,'card','2026-12-31T22:30:00Z')`);
    assert.equal((await settledFinance(db, "2026-12-31", "2026-12-31")).events.length, 0);
    assert.equal(Number((await settledFinance(db, "2027-01-01", "2027-01-01")).events[0].amount_ore), 10000);
    const attemptsBefore = rows.find(x => x.report_type === "daily").send_attempts;
    await db.query("UPDATE accounting_reports SET email_status='pending' WHERE report_type='daily'");
    await processAccountingQueue(db, { sendEmail: async () => { throw new Error("Isolated SMTP failure"); } });
    const failed = (await db.query("SELECT email_status,send_attempts,last_error,pdf_data FROM accounting_reports WHERE report_type='daily'")).rows[0];
    assert.equal(failed.email_status, "failed");
    assert.equal(failed.send_attempts, attemptsBefore + 1);
    assert.match(failed.last_error, /Isolated SMTP failure/);
    assert.ok(failed.pdf_data.length > 1000);
    await db.query("UPDATE accounting_reports SET lease_until=NULL WHERE report_type='daily'");
    let delivered = 0;
    await processAccountingQueue(db, { sendEmail: async row => { assert.equal(row.report_type, "daily"); delivered++; } });
    assert.equal(delivered, 1);
    assert.equal((await db.query("SELECT email_status FROM accounting_reports WHERE report_type='daily'")).rows[0].email_status, "sent");
  } finally { await db.close(); }
});
