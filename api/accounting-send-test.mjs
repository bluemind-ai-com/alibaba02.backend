import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const startedAt = new Date();
const recipients = ["Mohmedjamal488@gmail.com", "Blodan17@gmail.com"];
const log = (stage, details = {}) => process.stdout.write(`${JSON.stringify({ stage, ...details })}\n`);

log("started", { command: "accounting-send-test", sendRequested: process.argv.includes("--send-test-email") });

try {
  const data = JSON.parse(await readFile(new URL("./accounting-test-fixture.json", import.meta.url), "utf8"));
  assert.equal(data.orders.total, 6);
  assert.equal(data.products.length, 70);
  assert.equal(data.sales.capturedOre, 80500);
  assert.equal(data.sales.refundedOre, 42500);
  assert.equal(data.sales.netOre, 38000);
  log("fixture_verified", { orders: data.orders.total, products: data.products.length, netOre: data.sales.netOre, isolated: true });

  const { makeAccountingPdf } = await import("./accounting-pdf.js");
  const key = "2026-12-21";
  const pdf = await makeAccountingPdf({ type: "daily", key, version: 1, period: { from: key, to: key }, data,
    generatedAt: new Date("2026-12-21T12:00:00Z"), testMode: true });
  const pages = (pdf.toString("latin1").match(/\/Type \/Page\b/g) ?? []).length;
  assert.ok(pages >= 2);
  const filename = `TEST_Alibaba_Daily_Sales_Report_${key}.pdf`;
  log("pdf_created", { filename, bytes: pdf.length, pages, sha256: createHash("sha256").update(pdf).digest("hex") });

  if (!process.argv.includes("--send-test-email")) {
    log("not_sent", { reason: "--send-test-email was not supplied" });
  } else {
    const environment = { RESEND_API_KEY: Boolean(process.env.RESEND_API_KEY), MAIL_FROM: Boolean(process.env.MAIL_FROM) };
    log("environment_checked", environment);
    if (!environment.RESEND_API_KEY || !environment.MAIL_FROM) throw new Error("Resend environment is incomplete");
    const { sendReportEmail } = await import("./accounting.js");
    const row = { id: "7ed8a01c-2b4d-40e6-9a40-8d16cefc2026", report_type: "daily", period_key: key,
      recipients, pdf_data: pdf };
    let failed = false;
    for (const recipient of recipients) {
      log("send_started", { recipient });
      try {
        const result = await sendReportEmail(row, { testMode: true, testStartedAt: startedAt, testRecipient: recipient });
        log("resend_accepted", { recipient, emailId: result.id, deliveryConfirmed: false });
      } catch (error) {
        failed = true;
        log("send_failed", { recipient, error: error.message });
      }
    }
    if (failed) throw new Error("One or more test emails were not accepted by Resend");
    log("completed", { accepted: recipients.length, deliveryConfirmed: false });
  }
} catch (error) {
  log("fatal", { error: error.message, code: error.code ?? null });
  process.exitCode = 1;
}
