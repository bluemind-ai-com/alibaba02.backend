import { randomUUID } from "node:crypto";
import { z } from "zod";
import { report as analyticsReport } from "./analytics.js";
import { makeAccountingPdf } from "./accounting-pdf.js";
import { addDays, isMonthEnd, localClock, isSalesOpen } from "./accounting-time.js";

const restaurantId = "alibaba";
export const TEST_RECIPIENT = "Mohmedjamal488@gmail.com";
const isoDate = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
const hoursFor = (settings, date) => settings.weekly_hours?.[String((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7 + 1)] ?? { open: "09:00", close: "23:00" };
const emailReady = () => Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
const name = row => `Alibaba_${row.report_type === "monthly" ? "Monthly" : "Daily"}_Sales_Report_${row.period_key}.pdf`;
const settingsSchema = z.object({
  weekly_hours: z.record(z.string().regex(/^[1-7]$/), z.object({ open: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), close: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).refine(x => x.open < x.close)).refine(x => Object.keys(x).length <= 7),
  closed_dates: z.array(z.iso.date()).max(366),
  recipients: z.array(z.email()).min(1).max(5),
}).strict();

export async function getReportingSettings(db) {
  return (await db.query("SELECT * FROM restaurant_reporting_settings WHERE restaurant_id=$1", [restaurantId])).rows[0];
}

export async function assertSalesOpen(db, now = new Date()) {
  const settings = await getReportingSettings(db);
  if (!settings || !isSalesOpen(settings, now)) throw Object.assign(new Error("Försäljningen är stängd. Försök igen under öppettiderna."), { status: 409 });
}

async function bounds(db, startDate, endDate) {
  const settings = await getReportingSettings(db);
  const row = (await db.query(`SELECT ($1::date::timestamp + $3::time) AT TIME ZONE 'Europe/Stockholm' AS period_start,
    ($2::date::timestamp + $4::time) AT TIME ZONE 'Europe/Stockholm' AS period_end`, [startDate, endDate, hoursFor(settings, startDate).open, hoursFor(settings, endDate).close])).rows[0];
  return row;
}

export async function settledFinance(db, startDate, endDate) {
  const settings = await getReportingSettings(db);
  const lower = `(($1::date - 1)::timestamp + $4::time) AT TIME ZONE 'Europe/Stockholm'`;
  const upper = `($2::date::timestamp + $5::time) AT TIME ZONE 'Europe/Stockholm'`;
  const times = [startDate, endDate, restaurantId, hoursFor(settings, addDays(startDate, -1)).close, hoursFor(settings, endDate).close];
  const source = `CASE o.order_source WHEN 'kassasystem' THEN 'KASSASYSTEM' WHEN 'restaurant' THEN 'RESTAURANT_WEB' WHEN 'delivery' THEN 'DELIVERY' ELSE 'UNKNOWN' END`;
  const events = (await db.query(`SELECT e.kind,e.method,${source} AS channel,count(*)::int AS transactions,sum(e.amount_ore)::bigint AS amount_ore
    FROM financial_events e JOIN operational_orders o ON o.id=e.order_id
    WHERE o.restaurant_id=$3 AND e.status='confirmed' AND e.confirmed_at >= ${lower} AND e.confirmed_at < ${upper}
    GROUP BY e.kind,e.method,channel ORDER BY e.kind,e.method,channel`, times)).rows;
  const paymentFailures = (await db.query(`SELECT e.method,count(*)::int AS rejected FROM financial_events e JOIN operational_orders o ON o.id=e.order_id
    WHERE o.restaurant_id=$3 AND e.kind='capture' AND e.status='failed' AND e.created_at >= ${lower} AND e.created_at < ${upper}
    GROUP BY e.method ORDER BY e.method`, times)).rows;
  const paymentPending = (await db.query(`SELECT e.method,count(*)::int AS pending FROM financial_events e JOIN operational_orders o ON o.id=e.order_id
    WHERE o.restaurant_id=$3 AND e.kind='capture' AND e.status='pending' AND e.created_at >= ${lower} AND e.created_at < ${upper}
    GROUP BY e.method ORDER BY e.method`, times)).rows;
  const details = (await db.query(`SELECT o.order_number,o.order_source,o.total_ore,e.id AS event_id,e.kind,e.status,e.method,e.amount_ore,e.reason,e.confirmed_at,e.created_at
    FROM financial_events e JOIN operational_orders o ON o.id=e.order_id
    WHERE o.restaurant_id=$3 AND ((e.status='confirmed' AND e.confirmed_at >= ${lower} AND e.confirmed_at < ${upper})
      OR (e.status<>'confirmed' AND e.created_at >= ${lower} AND e.created_at < ${upper}))
    ORDER BY COALESCE(e.confirmed_at,e.created_at),o.order_number`, times)).rows;
  return { events, paymentFailures, paymentPending, details };
}

export async function buildAccountingReport(db, row, { testMode = false } = {}) {
  const start = row.report_type === "monthly" ? `${row.period_key}-01` : row.period_key;
  const end = row.report_type === "monthly" ? `${row.period_key}-${String(new Date(Date.UTC(Number(row.period_key.slice(0, 4)), Number(row.period_key.slice(5, 7)), 0)).getUTCDate()).padStart(2, "0")}` : row.period_key;
  const data = await analyticsReport(db, { from: start, to: end });
  const finance = await settledFinance(db, start, end);
  data.payments = finance.events;
  data.paymentFailures = finance.paymentFailures;
  data.paymentPending = finance.paymentPending;
  data.financialDetails = finance.details;
  data.sales.capturedOre = finance.events.filter(x => x.kind === "capture").reduce((n, x) => n + Number(x.amount_ore), 0);
  data.sales.refundedOre = finance.events.filter(x => x.kind === "refund").reduce((n, x) => n + Number(x.amount_ore), 0);
  data.sales.netOre = data.sales.capturedOre - data.sales.refundedOre;
  for (const channel of data.channels) {
    channel.capturedOre = finance.events.filter(x => x.channel === channel.channel && x.kind === "capture").reduce((n, x) => n + Number(x.amount_ore), 0);
    channel.refundedOre = finance.events.filter(x => x.channel === channel.channel && x.kind === "refund").reduce((n, x) => n + Number(x.amount_ore), 0);
    channel.netOre = channel.capturedOre - channel.refundedOre;
  }
  for (const event of finance.events) if (!data.channels.some(x => x.channel === event.channel)) data.channels.push({ channel: event.channel, orders: 0, capturedOre: event.kind === "capture" ? Number(event.amount_ore) : 0, refundedOre: event.kind === "refund" ? Number(event.amount_ore) : 0, netOre: event.kind === "capture" ? Number(event.amount_ore) : -Number(event.amount_ore) });
  const accounting = (await db.query(`SELECT count(*)::int AS paid_orders,
    count(*) FILTER (WHERE o.discount_ore IS NULL)::int AS unknown_discount_orders,
    count(*) FILTER (WHERE o.tax_ore IS NULL)::int AS unknown_tax_orders,
    COALESCE(sum(o.discount_ore),0)::bigint AS discount_ore,
    COALESCE(sum(o.tax_ore),0)::bigint AS tax_ore
    FROM operational_orders o WHERE o.restaurant_id=$3
      AND EXISTS (SELECT 1 FROM financial_events e WHERE e.order_id=o.id AND e.kind='capture' AND e.status='confirmed'
        AND e.confirmed_at >= (($1::date - 1)::timestamp + $4::time) AT TIME ZONE 'Europe/Stockholm'
        AND e.confirmed_at < ($2::date::timestamp + $5::time) AT TIME ZONE 'Europe/Stockholm')`,
    [start, end, restaurantId, hoursFor(await getReportingSettings(db), addDays(start, -1)).close, hoursFor(await getReportingSettings(db), end).close])).rows[0];
  data.accounting = accounting;
  data.cancellations = (await db.query(`SELECT order_number,order_source,total_ore,cancellation_reason,cancelled_at
    FROM operational_orders WHERE restaurant_id=$3 AND status='cancelled'
      AND cancelled_at >= ($1::date::timestamp AT TIME ZONE 'Europe/Stockholm')
      AND cancelled_at < (($2::date + 1)::timestamp AT TIME ZONE 'Europe/Stockholm') ORDER BY cancelled_at`, [start, end, restaurantId])).rows;
  const pdf = await makeAccountingPdf({ type: row.report_type, key: row.period_key, version: row.version, period: { from: start, to: end }, data, testMode });
  return { data, pdf };
}

export async function enqueueReport(db, type, key, startDate, endDate) {
  const settings = await getReportingSettings(db);
  const { period_start, period_end } = await bounds(db, startDate, endDate);
  await db.query(`INSERT INTO accounting_reports(id,restaurant_id,report_type,period_key,version,period_start,period_end,status,recipients)
    VALUES($1,$2,$3,$4,1,$5,$6,'pending',$7) ON CONFLICT (restaurant_id,report_type,period_key,version) DO NOTHING`,
    [randomUUID(), restaurantId, type, key, period_start, period_end, settings.recipients]);
}

async function claim(db, kind) {
  const rows = (await db.query(`WITH selected AS (
    SELECT id FROM accounting_reports WHERE restaurant_id=$1 AND
      ${kind === "generate" ? "(status IN ('pending','failed') OR (status='generating' AND lease_until<now())) AND (lease_until IS NULL OR lease_until<now())" : `status='ready' AND email_status IN (${emailReady() ? "'pending','failed','disabled'" : "'pending','failed'"}) AND (lease_until IS NULL OR lease_until<now())`}
      ORDER BY period_start,created_at FOR UPDATE SKIP LOCKED LIMIT 1)
    UPDATE accounting_reports r SET ${kind === "generate" ? "status='generating'" : "email_status='sending',send_attempts=send_attempts+1"},
      lease_until=now()+interval '5 minutes',updated_at=now()
    FROM selected WHERE r.id=selected.id RETURNING r.*`, [restaurantId])).rows;
  return rows[0];
}

async function mark(db, row, action, changes) {
  await db.query(`UPDATE accounting_reports SET ${changes},lease_until=NULL,updated_at=now() WHERE id=$1`, [row.id]);
  await db.query("INSERT INTO accounting_report_audit(report_id,action) VALUES($1,$2)", [row.id, action]);
}

export async function processAccountingQueue(db, { sendEmail = sendReportEmail } = {}) {
  let row = await claim(db, "generate");
  if (row) {
    try {
      const { pdf } = await buildAccountingReport(db, row);
      await db.query(`UPDATE accounting_reports SET status='ready',pdf_data=$2,storage_path=$3,generated_at=now(),lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=$1`, [row.id, pdf, `postgres://accounting_reports/${row.id}`]);
      await db.query("INSERT INTO accounting_report_audit(report_id,action) VALUES($1,'generated')", [row.id]);
    } catch (error) {
      await db.query("UPDATE accounting_reports SET status='failed',last_error=$2,lease_until=now()+interval '10 minutes',updated_at=now() WHERE id=$1", [row.id, String(error.message).slice(0, 500)]);
      console.error("Accounting generation failed", { code: error.code ?? "generation", reportId: row.id });
    }
    return true;
  }
  row = await claim(db, "email");
  if (!row) return false;
  if (!emailReady() && sendEmail === sendReportEmail) {
    await mark(db, row, "email_disabled", "email_status='disabled',last_error='Mail service not configured'");
    return true;
  }
  try {
    const result = await sendEmail(row);
    await db.query("UPDATE accounting_reports SET email_status='sent',sent_at=now(),email_provider_id=$2,last_error=NULL,lease_until=NULL,updated_at=now() WHERE id=$1", [row.id, result?.id ?? null]);
    await db.query("INSERT INTO accounting_report_audit(report_id,action) VALUES($1,'email_sent')", [row.id]);
  } catch (error) {
    await db.query("UPDATE accounting_reports SET email_status='failed',last_error=$2,lease_until=now()+interval '15 minutes',updated_at=now() WHERE id=$1", [row.id, String(error.message).slice(0, 500)]);
    console.error("Accounting delivery failed", { code: error.code ?? "delivery", reportId: row.id });
  }
  return true;
}

export async function sendReportEmail(row, { testMode = false, testStartedAt, testRecipient = TEST_RECIPIENT, http = fetch } = {}) {
  if (!emailReady()) throw new Error("Mail service is not configured");
  if (testMode && (!testStartedAt || Date.now() - testStartedAt.getTime() > 10 * 60_000 || Date.now() < testStartedAt.getTime())) throw new Error("Test delivery window expired");
  if (testMode && !["Mohmedjamal488@gmail.com", "Blodan17@gmail.com"].some(address => address.toLowerCase() === testRecipient.toLowerCase())) throw new Error("Test recipient is not approved");
  const monthly = row.report_type === "monthly";
  const response = await http("https://api.resend.com/emails", { method: "POST", signal: AbortSignal.timeout(20_000), headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": testMode ? `${row.id}:${testRecipient.toLowerCase()}` : row.id }, body: JSON.stringify({
    from: testMode ? "Alibaba Restaurant - Accounting <reports@mail.alibaba-restaurang.se>" : process.env.MAIL_FROM, to: testMode ? [testRecipient] : row.recipients,
    subject: testMode ? "Alibaba Restaurang – Testrapport | Ekonomisk dagsrapport" : `Ali Baba Restaurang – ${monthly ? "Månatlig" : "Daglig"} försäljningsrapport – ${row.period_key}`,
    text: testMode ? "Hej,\n\nBifogat finns en ekonomisk dagsrapport för granskning. Detta är en testrapport med simulerade uppgifter och inte ett bokföringsunderlag.\n\nMed vänliga hälsningar,\nAlibaba Restaurant – Accounting\nPowered by BlueMind" : "Hej,\nBifogat finns dagens försäljningsrapport för Ali Baba Restaurang, inklusive försäljning, betalningar, återbetalningar och sammanställning per försäljningskanal.\nRapporten har genererats automatiskt av Alibaba Kassasystem och BlueMind.\nMed vänliga hälsningar,\nAli Baba Restaurang\nPowered by BlueMind",
    attachments: [{ filename: testMode ? `TEST_${name(row)}` : name(row), content: Buffer.from(row.pdf_data).toString("base64") }],
  }) });
  if (!response.ok) throw new Error(`Mail provider status ${response.status}`);
  const result = await response.json();
  if (!result?.id) throw new Error("Mail provider did not return a message ID");
  return { id: result.id, recipient: testMode ? testRecipient : row.recipients };
}

export async function runAccountingSweep(db, now = new Date()) {
  const settings = await getReportingSettings(db);
  if (!settings) return;
  const clock = localClock(now);
  let date = isoDate(settings.reporting_started_on);
  let processed = 0;
  while (date <= clock.date && processed++ < 400) {
    const close = hoursFor(settings, date).close;
    if (date < clock.date || clock.minute >= Number(close.slice(0, 2)) * 60 + Number(close.slice(3))) {
      await enqueueReport(db, "daily", date, date, date);
      if (isMonthEnd(date)) await enqueueReport(db, "monthly", date.slice(0, 7), `${date.slice(0, 7)}-01`, date);
    }
    date = addDays(date, 1);
  }
  for (let i = 0; i < 3; i++) if (!await processAccountingQueue(db)) break;
}

export function registerAccountingRoutes({ route, pool, trustedMutation, deny }) {
  route("get", "/accounting/reports", ["manager"], async (req, res) => {
    const input = z.object({ type: z.enum(["daily", "monthly", "custom"]).optional(), from: z.iso.date().optional(), to: z.iso.date().optional() }).strict().parse(req.query);
    const rows = (await pool.query(`SELECT id,report_type,period_key,version,period_start,period_end,status,generated_at,email_status,recipients,sent_at,send_attempts,last_error FROM accounting_reports
      WHERE restaurant_id=$1 AND ($2::text IS NULL OR report_type=$2) AND ($3::date IS NULL OR period_start::date>=$3) AND ($4::date IS NULL OR period_start::date<=$4::date+1)
      ORDER BY period_start DESC,version DESC LIMIT 200`, [restaurantId, input.type ?? null, input.from ?? null, input.to ?? null])).rows;
    res.json({ reports: rows });
  });
  route("get", "/accounting/reports/:id/pdf", ["manager"], async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const row = (await pool.query("SELECT * FROM accounting_reports WHERE id=$1 AND restaurant_id=$2 AND status='ready'", [id, restaurantId])).rows[0];
    if (!row) throw deny(404, "Report not found");
    await pool.query("INSERT INTO accounting_report_audit(report_id,actor_account_id,action) VALUES($1,$2,'downloaded')", [id, req.operator.id]);
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name(row)}"`, "Cache-Control": "no-store" }).send(row.pdf_data);
  });
  route("get", "/accounting/settings", ["manager"], async (_req, res) => res.json(await getReportingSettings(pool)));
  route("put", "/accounting/settings", ["manager"], async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    const input = settingsSchema.parse(req.body);
    const row = (await pool.query("UPDATE restaurant_reporting_settings SET weekly_hours=$1,closed_dates=$2,recipients=$3,updated_at=now(),updated_by=$4 WHERE restaurant_id=$5 RETURNING *", [JSON.stringify(input.weekly_hours), input.closed_dates, input.recipients, req.operator.id, restaurantId])).rows[0];
    res.json(row);
  });
  route("post", "/accounting/reports/:id/resend", ["manager"], async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    if (!emailReady()) throw deny(503, "Mail service is not configured");
    const id = z.uuid().parse(req.params.id);
    const result = await pool.query("UPDATE accounting_reports SET email_status='pending',lease_until=NULL WHERE id=$1 AND restaurant_id=$2 AND status='ready' AND email_status<>'sending' RETURNING id", [id, restaurantId]);
    if (!result.rowCount) throw deny(409, "Report is not available for resend");
    await pool.query("INSERT INTO accounting_report_audit(report_id,actor_account_id,action) VALUES($1,$2,'resend_requested')", [id, req.operator.id]);
    res.json({ queued: true });
  });
}
