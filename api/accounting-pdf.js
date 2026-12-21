import PDFDocument from "pdfkit";
import { readFile } from "node:fs/promises";

const money = ore => `${(Number(ore ?? 0) / 100).toLocaleString("sv-SE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} SEK`;
const safe = value => String(value ?? "-").replace(/[\r\n\t]+/g, " ").slice(0, 130);
const label = { daily: "Daglig försäljningsrapport", monthly: "Månatlig försäljningsrapport", custom: "Försäljningsrapport" };

export async function makeAccountingPdf({ type, key, version, period, data, generatedAt = new Date(), testMode = false }) {
  const doc = new PDFDocument({ size: "A4", margin: 42, bufferPages: true, info: { Title: `${label[type]} ${key}`, Author: "Ali Baba Restaurang", CreationDate: generatedAt } });
  const chunks = [];
  doc.on("data", chunk => chunks.push(chunk));
  const complete = new Promise((resolve, reject) => { doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject); });
  doc.registerFont("Regular", await readFile(new URL("./node_modules/dejavu-fonts-ttf/ttf/DejaVuSans.ttf", import.meta.url)));
  doc.registerFont("Bold", await readFile(new URL("./node_modules/dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf", import.meta.url)));
  const pageBottom = 755;
  function ensure(height = 35) { if (doc.y + height > pageBottom) doc.addPage(); }
  function title(text) { ensure(45); doc.moveDown(0.7).font("Bold").fontSize(13).fillColor("#29180F").text(text); doc.moveDown(0.35); }
  function row(left, right = "") {
    doc.font("Regular").fontSize(8.5);
    const height = Math.max(doc.heightOfString(safe(left), { width: 350 }), doc.heightOfString(safe(right), { width: 155 })) + 9;
    ensure(height);
    const y = doc.y;
    doc.fillColor("#29180F").text(safe(left), 45, y, { width: 350 });
    doc.text(safe(right), 395, y, { width: 155, align: "right" });
    doc.y = y + height;
    doc.moveTo(45, doc.y - 3).lineTo(550, doc.y - 3).lineWidth(0.3).strokeColor("#D8D0C6").stroke();
  }
  try { doc.image(await readFile(new URL("./alibaba-logo-transparent.png", import.meta.url)), 45, 37, { fit: [52, 52] }); } catch { /* Logo can be replaced without affecting financial content. */ }
  doc.font("Bold").fontSize(17).fillColor("#29180F").text("Ali Baba Restaurang", 105, 45);
  doc.font("Regular").fontSize(10).text(label[type], 105, 69);
  doc.y = 107;
  if (testMode) { doc.font("Bold").fontSize(12).fillColor("#A52323").text("TESTRAPPORT – EJ BOKFÖRINGSUNDERLAG", 45, doc.y, { width: 505, align: "center" }); doc.moveDown(0.7); }
  row("Rapportnummer", `${type.toUpperCase()}-${key}-v${version}`);
  row("Period", `${period.from} – ${period.to}`);
  row("Skapad", new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" }).format(generatedAt));
  row("Valuta", "SEK");
  title("Försäljningsöversikt");
  row("Beställningar", data.orders.total);
  row("Betalda beställningar", data.orders.paid);
  row("Slutförda beställningar", data.orders.completed);
  row("Obetalda beställningar", data.orders.unpaid);
  row("Pågående beställningar", data.orders.in_progress);
  row("Avbrutna beställningar", data.orders.cancelled);
  row("Bekräftade betalningar", money(data.sales.capturedOre));
  row("Bekräftade återbetalningar", money(data.sales.refundedOre));
  row("Netto", money(data.sales.netOre));
  const knownDiscount = data.accounting && !data.accounting.unknown_discount_orders;
  const knownTax = data.accounting && !data.accounting.unknown_tax_orders;
  row("Rabatter", knownDiscount ? money(data.accounting.discount_ore) : "Ej fastställt i källdata");
  row("Försäljning före rabatter", knownDiscount ? money(data.sales.capturedOre + Number(data.accounting.discount_ore)) : "Ej fastställt i källdata");
  row("Moms", knownTax ? money(data.accounting.tax_ore) : "Ej fastställt i källdata");
  row("Försäljning exklusive moms", knownTax ? money(data.sales.netOre - Number(data.accounting.tax_ore)) : "Ej fastställt i källdata");
  title("Försäljningskanaler");
  for (const channel of ["KASSASYSTEM", "RESTAURANT_WEB", "DELIVERY", "UNKNOWN"]) {
    const c = data.channels.find(x => x.channel === channel);
    row(channel, `${c?.orders ?? 0} order · ${money(c?.netOre ?? 0)}`);
  }
  title("Betalningsmetoder");
  for (const p of data.payments) row(`${p.method} · ${p.kind} · ${p.transactions} st`, money(p.amount_ore));
  for (const p of data.paymentFailures) row(`${p.method} · misslyckade`, `${p.rejected} st`);
  for (const p of data.paymentPending ?? []) row(`${p.method} · väntande`, `${p.pending} st`);
  if (!data.payments.length && !data.paymentFailures.length) row("Inga verifierade betalningshändelser");
  title("Produkter – hela katalogen");
  for (const p of [...data.products].sort((a, b) => safe(a.category_id).localeCompare(safe(b.category_id)) || safe(a.product_name).localeCompare(safe(b.product_name)))) {
    row(`${p.product_id} · ${p.product_name} · ${p.category_id}`, `${p.quantity} st · ${money(p.item_snapshot_ore)}`);
    for (const option of p.options ?? []) row(`  ${option.option_name}`, `${option.quantity} st`);
  }
  title("Mest och minst sålda produkter");
  const ranked = [...data.products].sort((a, b) => Number(b.quantity) - Number(a.quantity));
  for (const p of ranked.slice(0, 10)) row(p.product_name, `${p.quantity} st`);
  row("Produkter utan försäljning", ranked.filter(p => Number(p.quantity) === 0).length);
  title("Avbrutna beställningar");
  for (const c of data.cancellations ?? []) row(`#${c.order_number} · ${c.order_source} · ${safe(c.cancellation_reason)}`, money(c.total_ore));
  if (!(data.cancellations ?? []).length) row("Inga avbrutna beställningar");
  title("Betalningar, fel och återbetalningar");
  for (const e of data.financialDetails ?? []) row(`#${e.order_number} · ${e.kind} · ${e.status} · ${e.method} · ${safe(e.reason)}`, `${money(e.amount_ore)} · ${String(e.event_id).slice(0, 8)}`);
  if (!(data.financialDetails ?? []).length) row("Inga registrerade betalningshändelser");
  if (type === "monthly") { title("Försäljning per dag"); for (const day of data.orders.daily) row(day.day, `${day.orders} order`); }
  title("Redovisningsprincip");
  doc.font("Regular").fontSize(8).text("Endast bekräftade finansiella händelser räknas som försäljning. Senare betalningar och återbetalningar bokförs på bekräftelsedagen. Produktbelopp är historiska orderradsbelopp och inte verifierad nettofördelning. Testbetalningar ingår inte. Saknade skatte- och rabattunderlag uppskattas inte.", { width: 500 });
  const pages = doc.bufferedPageRange();
  for (let i = 0; i < pages.count; i++) { doc.switchToPage(i); if (testMode) doc.font("Bold").fontSize(7).fillColor("#A52323").text("TESTRAPPORT – EJ BOKFÖRINGSUNDERLAG", 42, 18, { width: 510, align: "center" }); doc.font("Regular").fontSize(7).fillColor("#736B64").text(`Powered by BlueMind · Sida ${i + 1} av ${pages.count}`, 42, 803, { width: 510, align: "center" }); }
  doc.end();
  return complete;
}
