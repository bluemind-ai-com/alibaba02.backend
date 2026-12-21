import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { buildAccountingReport, enqueueReport, sendReportEmail, TEST_RECIPIENT } from "./accounting.js";
import { seedCatalog } from "./catalog.js";

const testStartedAt = new Date();
const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm", year: "numeric", month: "2-digit", day: "2-digit" }).format(testStartedAt);
const db = new PGlite();
const out = new URL("../.accounting-samples/", import.meta.url);
const at = (hour, minute = 0) => `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`;

async function addOrder({ source, status, products, discountOre = 0, method = "card", payment = "confirmed", refundOre = 0, cancelled = false }) {
  const id = randomUUID();
  const subtotal = products.reduce((sum, line) => sum + line.product.price_ore * line.quantity, 0);
  const total = subtotal - discountOre;
  const taxOre = Math.round(total * 12 / 112);
  await db.query(`INSERT INTO operational_orders(id,status,fulfilment,total_ore,order_source,created_at,discount_ore,tax_ore,tax_rate_basis_points,cancelled_at,cancellation_reason)
    VALUES($1,$2,'pickup',$3,$4,$5,$6,$7,1200,$8,$9)`, [id, status, total, source, at(11), discountOre, taxOre, cancelled ? at(14) : null, cancelled ? "Kundens begäran" : null]);
  for (const { product, quantity, option } of products) {
    const item = (await db.query("INSERT INTO operational_order_items(order_id,product_id,product_name,quantity,unit_price_ore) VALUES($1,$2,$3,$4,$5) RETURNING id", [id, product.id, product.name, quantity, product.price_ore])).rows[0];
    if (option) await db.query("INSERT INTO operational_order_item_options(item_id,option_id,option_name,unit_price_ore) VALUES($1,$2,$3,$4)", [item.id, option.id, option.name, option.price_ore]);
  }
  const paymentId = randomUUID();
  await db.query("INSERT INTO operational_payments(id,order_id,status,amount_ore,created_at) VALUES($1,$2,$3,$4,$5)", [paymentId, id, payment === "confirmed" ? "paid" : payment, total, at(12)]);
  await db.query(`INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,reason,confirmed_at,created_at)
    VALUES($1,$2,$3,$4,'capture',$5,$6,$7,$8,$9,$10)`, [randomUUID(), `fixture-${id}-capture`, id, paymentId, payment, total, method, payment === "failed" ? "Testad kortvägran" : null, payment === "confirmed" ? at(12, 10) : null, at(12)]);
  if (refundOre) await db.query(`INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,reason,confirmed_at,created_at)
    VALUES($1,$2,$3,$4,'refund','confirmed',$5,$6,'Testad återbetalning',$7,$7)`, [randomUUID(), `fixture-${id}-refund`, id, paymentId, refundOre, method, at(16)]);
  return { id, subtotal, total, discountOre, taxOre, refundOre, payment };
}

try {
  const names = { 1:"operations",2:"google_identity",4:"customer_support",5:"customer_feedback",6:"customer_avatar",7:"customer_refresh",8:"customer_cart",9:"mock_payments",10:"mock_order_lifecycle",11:"mock_delivery",12:"mock_payment_status",13:"customer_delivery_address",14:"shared_order_numbers",15:"messaging",16:"catalog_management",17:"remove_test_catalog",18:"analytics",19:"accounting_reports" };
  for (const [version, name] of Object.entries(names)) await db.exec(await readFile(new URL(`./postgres/${version.padStart(3,"0")}_${name}.sql`, import.meta.url), "utf8"));
  await seedCatalog(db);
  const products = (await db.query("SELECT id,name,price_ore FROM operational_products ORDER BY sort_order,id LIMIT 8")).rows;
  assert.equal((await db.query("SELECT count(*)::int AS count FROM operational_products")).rows[0].count, 70);
  const orders = [];
  orders.push(await addOrder({ source: "kassasystem", status: "completed", products: [{ product: products[0], quantity: 2 }, { product: products[1], quantity: 1 }], discountOre: 1000, method: "card" }));
  orders.push(await addOrder({ source: "restaurant", status: "completed", products: [{ product: products[2], quantity: 3 }], discountOre: 500, method: "swish", refundOre: 2000 }));
  const delivery = await addOrder({ source: "delivery", status: "delivered", products: [{ product: products[3], quantity: 2 }, { product: products[4], quantity: 1 }], method: "apple_pay" });
  orders.push(delivery);
  await db.query("INSERT INTO financial_events(id,event_key,order_id,payment_id,kind,status,amount_ore,method,reason,confirmed_at,created_at) SELECT $1,$2,order_id,id,'refund','confirmed',amount_ore,'apple_pay','Full återbetalning',$3,$3 FROM operational_payments WHERE order_id=$4", [randomUUID(), `fixture-${delivery.id}-full-refund`, at(17), delivery.id]);
  orders.push(await addOrder({ source: "restaurant", status: "new", products: [{ product: products[5], quantity: 1 }], payment: "pending", method: "google_pay" }));
  orders.push(await addOrder({ source: "kassasystem", status: "cancelled", products: [{ product: products[6], quantity: 1 }], payment: "failed", method: "card", cancelled: true }));
  orders.push(await addOrder({ source: "delivery", status: "new", products: [{ product: products[7], quantity: 1 }], payment: "pending", method: "swish" }));

  await enqueueReport(db, "daily", date, date, date);
  const row = (await db.query("SELECT * FROM accounting_reports WHERE report_type='daily'")).rows[0];
  assert.deepEqual(row.recipients.map(x => x.toLowerCase()).sort(), ["blodan17@gmail.com", "nm.underlag@gmail.com"].sort());
  const { data, pdf } = await buildAccountingReport(db, row, { testMode: true });
  const expectedCaptured = orders.filter(x => x.payment === "confirmed").reduce((n, x) => n + x.total, 0);
  assert.equal(data.sales.capturedOre, expectedCaptured);
  assert.equal(data.sales.refundedOre, 2000 + delivery.total);
  assert.equal(data.sales.netOre, expectedCaptured - 2000 - delivery.total);
  assert.equal(Number(data.accounting.discount_ore), 1500);
  assert.equal(data.accounting.unknown_tax_orders, 0);
  assert.equal(data.paymentFailures.reduce((n, x) => n + x.rejected, 0), 1);
  assert.equal(data.paymentPending.reduce((n, x) => n + x.pending, 0), 2);
  assert.equal(data.cancellations.length, 1);
  assert.equal(data.products.length, 70);
  const pageCount = (pdf.toString("latin1").match(/\/Type \/Page\b/g) ?? []).length;
  assert.ok(pageCount >= 2);
  await db.query("UPDATE accounting_reports SET status='ready',pdf_data=$2,generated_at=now(),storage_path=$3,email_status='disabled' WHERE id=$1", [row.id, pdf, `isolated://${row.id}`]);
  await mkdir(out, { recursive: true });
  const filename = `TEST_Alibaba_Daily_Sales_Report_${date}.pdf`;
  await writeFile(new URL(filename, out), pdf);
  const metadata = { reportId: row.id, filename, bytes: pdf.length, pages: pageCount, recipients: [TEST_RECIPIENT, "Blodan17@gmail.com"], capturedOre: data.sales.capturedOre, refundedOre: data.sales.refundedOre, netOre: data.sales.netOre, orderCount: data.orders.total, productCount: data.products.length, mailStatus: "not_sent", messages: [] };
  if (process.argv.includes("--send-test-email")) {
    for (const testRecipient of metadata.recipients) {
      try {
        const result = await sendReportEmail({ ...row, pdf_data: pdf }, { testMode: true, testStartedAt, testRecipient });
        metadata.messages.push({ recipient: testRecipient, status: "accepted", providerId: result.id });
      } catch (error) {
        metadata.messages.push({ recipient: testRecipient, status: "failed", error: error.message });
        process.exitCode = 1;
      }
    }
    metadata.mailStatus = metadata.messages.every(message => message.status === "accepted") ? "accepted" : "partial_or_failed";
  }
  await writeFile(new URL("test-report-result.json", out), JSON.stringify(metadata, null, 2));
  process.stdout.write(`${JSON.stringify(metadata)}\n`);
} finally { await db.close(); }
