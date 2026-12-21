import PDFDocument from "pdfkit";
import { readFile } from "node:fs/promises";
import { calculateReceipt } from "./receipt-calculation.js";
import QRCode from "qrcode";

export const reviewUrl = "https://alibaba-restaurang.se/review";

const ore = value => `${(value / 100).toLocaleString("sv-SE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kr`;
const clean = value => String(value ?? "").replace(/[\r\n\t]/g, " ").slice(0, 100);

export async function makeTrainingReceiptPdf({ lines, method, fulfilment, at = new Date() }) {
  if (!["cash", "card", "swish"].includes(method) || !["dine_in", "pickup", "delivery"].includes(fulfilment)) throw new Error("Invalid training receipt context");
  const result = calculateReceipt(lines);
  const height = Math.max(550, 440 + result.items.length * 45 + result.tax.length * 22);
  const doc = new PDFDocument({ size: [226.77, height], margin: 15, info: { Title: "ÖVNING — EJ KVITTO", CreationDate: at } });
  const chunks = [];
  const complete = new Promise((resolve, reject) => { doc.on("data", chunk => chunks.push(chunk)); doc.on("error", reject); doc.on("end", () => resolve(Buffer.concat(chunks))); });
  doc.registerFont("Regular", await readFile(new URL("./node_modules/dejavu-fonts-ttf/ttf/DejaVuSans.ttf", import.meta.url)));
  doc.registerFont("Bold", await readFile(new URL("./node_modules/dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf", import.meta.url)));
  const row = (label, amount, bold = false) => {
    const y = doc.y;
    doc.font(bold ? "Bold" : "Regular").fontSize(8).text(clean(label), 15, y, { width: 136 });
    doc.text(amount, 150, y, { width: 62, align: "right" });
    doc.y = Math.max(doc.y, y + 15);
    doc.x = 15;
  };
  try { doc.image(await readFile(new URL("./alibaba-logo-transparent.png", import.meta.url)), 97, 16, { fit: [33, 33] }); } catch { /* Training output remains readable without logo. */ }
  doc.y = 56;
  doc.font("Bold").fontSize(12).text("ÖVNING — EJ KVITTO", { align: "center" });
  doc.font("Regular").fontSize(7).text("Ingen betalning eller försäljning har skett", { align: "center" });
  doc.moveDown().font("Bold").fontSize(9).text("Ali Baba Restaurang", { align: "center" });
  doc.font("Regular").fontSize(7).text("Juridiskt namn, org.nr och adress: ej verifierade", { align: "center" });
  doc.moveDown().text(new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" }).format(at));
  doc.text("Kvittonummer: ej tilldelat · Kassabeteckning: övning");
  doc.text("Kontrollsystem: ej anslutet");
  doc.text(`Beställningstyp: ${fulfilment} · Betalsätt: ${method}`);
  doc.moveDown();
  for (const item of result.items) {
    doc.font("Bold").fontSize(8).text(clean(item.name), { width: 195 });
    row(`${item.quantity} × ${ore(item.unitPriceOre)}`, ore(item.payableOre));
    if (item.discountOre) row("Rabatt", `-${ore(item.discountOre)}`);
    doc.font("Regular").fontSize(7).text(`Moms ${(item.vatBasisPoints / 100).toLocaleString("sv-SE")}%`);
    doc.moveDown(0.35);
  }
  doc.moveTo(15, doc.y).lineTo(212, doc.y).stroke(); doc.moveDown(0.5);
  row("Totalt", ore(result.totalOre), true);
  for (const group of result.tax) row(`Moms ${group.vatBasisPoints / 100}%`, ore(group.vatOre));
  row("Moms totalt", ore(result.vatOre));
  doc.moveDown(0.7).font("Bold").fontSize(9).text("Hur var din upplevelse?", { align: "center" });
  doc.font("Regular").fontSize(7).text("Skanna QR-koden och lämna gärna ett omdöme.", { align: "center" });
  const qr = await QRCode.toBuffer(reviewUrl, { type: "png", width: 420, margin: 2, errorCorrectionLevel: "M" });
  doc.image(qr, 55, doc.y + 8, { width: 116, height: 116 });
  doc.y += 138;
  doc.font("Regular").fontSize(7).text("Tack för ditt besök!", { align: "center" });
  doc.moveDown().font("Bold").fontSize(10).text("ÖVNING — EJ KVITTO", { align: "center" });
  doc.font("Regular").fontSize(7).text("Powered by BlueMind", { align: "center" });
  doc.end();
  return complete;
}
