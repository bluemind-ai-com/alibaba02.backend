import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import sharp from "sharp";
import { readFile } from "node:fs/promises";
import { calculateReceipt } from "./receipt-calculation.js";
import { reviewUrl } from "./receipt-pdf.js";

const WIDTH = 226.77; // 80 mm at 72 points per inch.
const M = 15;
const RIGHT = WIDTH - M;
const themes = {
  minimal: { ink: "#29180F", accent: "#79513B", panel: "#F5EFE6", gap: 8, rule: 0.5 },
  modern: { ink: "#29180F", accent: "#29180F", panel: "#F5EFE6", gap: 11, rule: 1 },
  luxury: { ink: "#29180F", accent: "#79513B", panel: "#F5EFE6", gap: 14, rule: 1.2 },
};
const money = value => `${(value / 100).toLocaleString("sv-SE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kr`;
const safe = (value, limit = 120) => String(value ?? "").replace(/[\r\n\t]/g, " ").slice(0, limit);
function wrap(value, limit) {
  const words = safe(value, 120).split(/\s+/);
  const rows = [];
  let current = "";
  for (let word of words) {
    if (current && `${current} ${word}`.length > limit) { rows.push(current); current = ""; }
    while (word.length > limit) { rows.push(word.slice(0, limit)); word = word.slice(limit); }
    if (word) current = current ? `${current} ${word}` : word;
  }
  if (current) rows.push(current);
  return rows;
}
const xml = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]);
const swedishDate = value => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" }).format(value);

function qrCommands(url, x, y, size, color) {
  const code = QRCode.create(url, { errorCorrectionLevel: "H" });
  const n = code.modules.size;
  const cell = size / (n + 8);
  const commands = [{ type: "rect", x, y, w: size, h: size, fill: "#FFFFFF" }];
  const finder = (r, c) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!code.modules.get(r, c) || finder(r, c)) continue;
    commands.push({ type: "circle", x: x + (c + 4.5) * cell, y: y + (r + 4.5) * cell, radius: cell * 0.46, fill: color });
  }
  for (const [r, c] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
    const fx = x + (c + 4) * cell, fy = y + (r + 4) * cell;
    commands.push({ type: "roundRect", x: fx, y: fy, w: 7 * cell, h: 7 * cell, radius: 1.3 * cell, fill: color });
    commands.push({ type: "roundRect", x: fx + cell, y: fy + cell, w: 5 * cell, h: 5 * cell, radius: cell, fill: "#FFFFFF" });
    commands.push({ type: "roundRect", x: fx + 2 * cell, y: fy + 2 * cell, w: 3 * cell, h: 3 * cell, radius: 0.6 * cell, fill: color });
  }
  return commands;
}

export function layoutSignatureReceipt({ variant = "minimal", thermal = true, lines, method, fulfilment, at = new Date(), brand = {}, orderNumber = "—" }) {
  if (!themes[variant]) throw new Error("Unknown signature receipt variant");
  if (!URL.canParse(brand.reviewUrl ?? reviewUrl) || new URL(brand.reviewUrl ?? reviewUrl).protocol !== "https:") throw new Error("Review URL must be HTTPS");
  const result = calculateReceipt(lines);
  const theme = themes[variant];
  const hex = value => /^#[0-9a-fA-F]{6}$/.test(value);
  for (const value of Object.values(brand.colors ?? {})) if (!hex(value)) throw new Error("Brand colors must be six-digit hex values");
  const ink = thermal ? "#000000" : brand.colors?.ink ?? theme.ink;
  const accent = thermal ? "#000000" : brand.colors?.accent ?? theme.accent;
  const panel = thermal ? "#FFFFFF" : brand.colors?.panel ?? theme.panel;
  const copy = { reviewTitle: "Hur var ditt besök?", reviewPrompt: "Skanna och dela din upplevelse med oss.", thanks: "Tack för ditt besök!", ...brand.texts };
  const commands = [];
  const add = command => commands.push(command);
  const text = (value, x, y, size = 8, options = {}) => add({ type: "text", value: safe(value, 160), x, y, size, color: options.color ?? ink, bold: !!options.bold, align: options.align ?? "left", width: options.width ?? RIGHT - x });
  const line = (y, x = M, width = RIGHT - M, color = ink, thickness = theme.rule) => add({ type: "line", x, y, width, color, thickness });
  const centered = (value, y, size, bold = false, color = ink) => text(value, M, y, size, { bold, color, width: RIGHT - M, align: "center" });
  let y = 16;
  const logoSize = variant === "luxury" ? 58 : 50;
  add({ type: "image", name: "alibaba", x: (WIDTH - logoSize) / 2, y, w: logoSize, h: logoSize });
  y += logoSize + 5;
  centered(brand.restaurantName ?? "Ali Baba Restaurang", y, variant === "luxury" ? 12 : 11, true); y += 17;
  centered(brand.legalName ?? "Företagsuppgifter ej verifierade", y, 6.7); y += 11;
  if (brand.organisationNumber) { centered(`Org.nr ${safe(brand.organisationNumber, 30)}`, y, 6.7); y += 10; }
  if (brand.salesAddress) { centered(brand.salesAddress, y, 6.7); y += 10; }
  y += theme.gap;
  if (variant === "modern") add({ type: "rect", x: M, y, w: RIGHT - M, h: 31, fill: ink });
  if (variant === "luxury") { line(y, M + 39, RIGHT - M - 78, accent, 1.4); y += 9; }
  centered("ÖVNING — EJ KVITTO", y + (variant === "modern" ? 7 : 0), 10, true, variant === "modern" ? "#FFFFFF" : ink);
  y += variant === "modern" ? 39 : 18;
  if (variant !== "luxury") { centered("Ingen betalning eller försäljning har skett", y, 6.5); y += 17; }
  line(y, M, RIGHT - M, accent); y += 11;
  const meta = [
    ["Datum", swedishDate(at)], ["Kvittonr", "Ej tilldelat"],
    ["Order", orderNumber], ["Betalsätt", ({ cash: "Kontant", card: "Kort", swish: "Swish" })[method] ?? safe(method)],
  ];
  for (let index = 0; index < meta.length; index += 2) {
    for (const [col, entry] of [[M, meta[index]], [WIDTH / 2 + 5, meta[index + 1]]]) {
      add({ type: "metaIcon", x: col, y: y + 1, kind: entry[0] === "Datum" ? "calendar" : "tag", color: accent });
      text(entry[0].toUpperCase(), col + 14, y, variant === "luxury" ? 7 : 6.2, { bold: true, color: accent, width: 75 });
      text(entry[1], col + 14, y + 11, variant === "luxury" ? 8.3 : 7.3, { bold: variant === "luxury", width: 82 });
    }
    y += variant === "luxury" ? 31 : 28;
  }
  text(`Beställning: ${{ dine_in: "Äta här", pickup: "Ta med", delivery: "Leverans" }[fulfilment] ?? safe(fulfilment)}`, M, y, 7); y += 17;
  line(y); y += 12;
  if (variant === "luxury") { centered("DIN BESTÄLLNING", y, 7, true, accent); y += 18; }
  for (const item of result.items) {
    const nameRows = wrap(item.name, 25);
    for (const [index, nameRow] of nameRows.entries()) {
      text(nameRow, M, y + index * 12, 8.5, { bold: true, width: 146 });
    }
    text(money(item.payableOre), RIGHT - 74, y, 8.5, { bold: true, align: "right", width: 74 });
    y += Math.max(14, nameRows.length * 12 + 2);
    text(`${item.quantity} × ${money(item.unitPriceOre)} / st`, M, y, variant === "luxury" ? 7.4 : 7, { color: accent }); y += 11;
    if (item.discountOre) { text("Rabatt", M + 7, y, variant === "luxury" ? 7.2 : 6.9); text(`−${money(item.discountOre)}`, RIGHT - 70, y, variant === "luxury" ? 7.2 : 6.9, { align: "right", width: 70 }); y += 11; }
    const original = lines[result.items.indexOf(item)];
    for (const extra of (Array.isArray(original.extras) ? original.extras : []).slice(0, 3)) { text(`+ ${safe(extra, 35)}`, M + 7, y, variant === "luxury" ? 7.2 : 6.9); y += 10; }
    y += theme.gap;
    if (variant !== "minimal") { line(y, M + 7, RIGHT - M - 14, "#B8B8B8", 0.4); y += 9; }
  }
  y += 2;
  line(y, M, RIGHT - M, accent, variant === "luxury" ? 1.5 : 1); y += 13;
  if (variant === "modern") add({ type: "rect", x: M, y: y - 4, w: RIGHT - M, h: 47, fill: panel });
  text("TOTALT", M + (variant === "modern" ? 9 : 0), y + 5, 9.5, { bold: true });
  text(money(result.totalOre), RIGHT - 100 - (variant === "modern" ? 9 : 0), y, 16, { bold: true, align: "right", width: 100 });
  y += 49;
  text("MOMS", M, y, 7.5, { bold: true }); y += 14;
  text("Sats", M, y, 6.7, { bold: true });
  text("Exkl. moms", M + 45, y, 6.7, { bold: true });
  text("Moms", M + 111, y, 6.7, { bold: true });
  text("Totalt", RIGHT - 41, y, 6.7, { bold: true, align: "right", width: 41 }); y += 12;
  line(y, M, RIGHT - M, "#B8B8B8", 0.5); y += 6;
  for (const group of result.tax) {
    text(`${group.vatBasisPoints / 100} %`, M, y, 6.5);
    text(money(group.grossOre - group.vatOre), M + 44, y, 6.5);
    text(money(group.vatOre), M + 111, y, 6.5);
    text(money(group.grossOre), RIGHT - 45, y, 6.5, { align: "right", width: 45 }); y += 13;
  }
  y += theme.gap + 9; line(y); y += 15;
  centered("★★★★★", y, 10, false, accent); y += 17;
  centered(copy.reviewTitle, y, 10, true); y += 16;
  if (variant !== "luxury") { centered(copy.reviewPrompt, y, 6.8); y += 14; }
  const qrSize = 125, qrX = (WIDTH - qrSize) / 2;
  commands.push(...qrCommands(brand.reviewUrl ?? reviewUrl, qrX, y, qrSize, accent));
  add({ type: "circle", x: WIDTH / 2, y: y + qrSize / 2, radius: 9.2, fill: "#FFFFFF" });
  add({ type: "image", name: "alibaba", x: WIDTH / 2 - 7, y: y + qrSize / 2 - 7, w: 14, h: 14 });
  y += qrSize + 10;
  if (variant === "luxury") {
    const linkText = new URL(brand.reviewUrl ?? reviewUrl).host + new URL(brand.reviewUrl ?? reviewUrl).pathname;
    add({ type: "reviewLink", value: linkText, href: brand.reviewUrl ?? reviewUrl, x: M, y, width: RIGHT - M, size: 7.7, color: ink });
    y += 19;
  }
  centered(copy.thanks, y, 8.5, true); y += 18;
  if (variant !== "luxury") { centered("ÖVNING — EJ KVITTO", y, 8, true); y += 20; }
  line(y, M + 16, RIGHT - M - 32, accent, 0.5); y += 11;
  if (variant === "luxury") {
    centered("Utvecklat av", y, 7.2); y += 13;
    add({ type: "image", name: "bluemind", x: WIDTH / 2 - 35, y: y - 1, w: 16, h: 16 });
    text("BlueMind", WIDTH / 2 - 15, y + 2, 9, { bold: true, width: 65 });
    y += 19;
    centered("bluemindwebservice.com", y, 7.2); y += 17;
  } else {
    text("Powered by", WIDTH / 2 - 43, y + 2, 6.5, { width: 47, align: "right" });
    add({ type: "image", name: "bluemind", x: WIDTH / 2 + 5, y: y - 1, w: 12, h: 12 });
    text("BlueMind", WIDTH / 2 + 19, y + 2, 6.5, { bold: true, width: 50 });
    y += 19;
  }
  return { width: WIDTH, height: y, commands, totalOre: result.totalOre, vatOre: result.vatOre, reviewUrl: brand.reviewUrl ?? reviewUrl };
}

async function assets(thermal, brand) {
  const alibaba = brand.logo ?? await readFile(new URL("./alibaba-logo-transparent.png", import.meta.url));
  const bluemind = brand.blueMindLogo ?? await readFile(new URL("./bluemind-geometric-logo.png", import.meta.url));
  const normalize = buffer => sharp(buffer).resize(512, 512, { fit: "contain", background: "#FFFFFF00" }).png().toBuffer();
  if (!thermal) return { alibaba: await normalize(alibaba), bluemind: await normalize(bluemind) };
  return {
    alibaba: await sharp(await normalize(alibaba)).flatten({ background: "#FFFFFF" }).greyscale().threshold(160).png().toBuffer(),
    bluemind: await sharp(await normalize(bluemind)).greyscale().threshold(160).png().toBuffer(),
  };
}

export async function renderSignatureReceipt(input) {
  const model = layoutSignatureReceipt(input);
  const images = await assets(input.thermal ?? true, input.brand ?? {});
  const regular = await readFile(new URL("./node_modules/dejavu-fonts-ttf/ttf/DejaVuSans.ttf", import.meta.url));
  const bold = await readFile(new URL("./node_modules/dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf", import.meta.url));
  const doc = new PDFDocument({ size: [model.width, model.height], margin: 0, info: { Title: "ÖVNING — EJ KVITTO" } });
  doc.registerFont("Regular", regular); doc.registerFont("Bold", bold);
  const chunks = [];
  const finished = new Promise((resolve, reject) => { doc.on("data", part => chunks.push(part)); doc.on("error", reject); doc.on("end", () => resolve(Buffer.concat(chunks))); });
  const svg = [`<svg xmlns="http://www.w3.org/2000/svg" width="${model.width * 4}" height="${model.height * 4}" viewBox="0 0 ${model.width} ${model.height}"><rect width="100%" height="100%" fill="#FFFFFF"/>`];
  for (const c of model.commands) {
    if (c.type === "reviewLink") {
      doc.fillColor(c.color).font("Bold").fontSize(c.size).text(c.value, c.x, c.y, { width: c.width, align: "center", lineBreak: false });
      if (!(input.thermal ?? true)) doc.link(c.x, c.y, c.width, c.size + 5, c.href);
      svg.push(`<text x="${c.x + c.width / 2}" y="${c.y + c.size}" font-family="DejaVu Sans, Arial" font-size="${c.size}" font-weight="700" text-anchor="middle" fill="${c.color}">${xml(c.value)}</text>`);
    } else if (c.type === "text") {
      doc.fillColor(c.color).font(c.bold ? "Bold" : "Regular").fontSize(c.size).text(c.value, c.x, c.y, { width: c.width, align: c.align, lineBreak: false });
      const anchor = c.align === "right" ? "end" : c.align === "center" ? "middle" : "start";
      const tx = c.align === "right" ? c.x + c.width : c.align === "center" ? c.x + c.width / 2 : c.x;
      svg.push(`<text x="${tx}" y="${c.y + c.size}" font-family="DejaVu Sans, Arial" font-size="${c.size}" font-weight="${c.bold ? 700 : 400}" text-anchor="${anchor}" fill="${c.color}">${xml(c.value)}</text>`);
    } else if (c.type === "line") {
      doc.moveTo(c.x, c.y).lineTo(c.x + c.width, c.y).lineWidth(c.thickness).strokeColor(c.color).stroke();
      svg.push(`<path d="M${c.x} ${c.y}h${c.width}" stroke="${c.color}" stroke-width="${c.thickness}"/>`);
    } else if (c.type === "rect" || c.type === "roundRect") {
      doc.fillColor(c.fill)[c.type === "rect" ? "rect" : "roundedRect"](c.x, c.y, c.w, c.h, c.radius ?? 0).fill();
      svg.push(`<rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" rx="${c.radius ?? 0}" fill="${c.fill}"/>`);
    } else if (c.type === "circle") {
      doc.fillColor(c.fill).circle(c.x, c.y, c.radius).fill();
      svg.push(`<circle cx="${c.x}" cy="${c.y}" r="${c.radius}" fill="${c.fill}"/>`);
    } else if (c.type === "image") {
      doc.image(images[c.name], c.x, c.y, { fit: [c.w, c.h] });
      svg.push(`<image x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" href="data:image/png;base64,${images[c.name].toString("base64")}"/>`);
    } else if (c.type === "metaIcon") {
      const path = c.kind === "calendar" ? `M${c.x} ${c.y + 2}h9v9h-9z M${c.x} ${c.y + 5}h9 M${c.x + 2} ${c.y}v4 M${c.x + 7} ${c.y}v4` : `M${c.x} ${c.y + 2}h8l2 2v7h-10z M${c.x + 2} ${c.y + 5}h5 M${c.x + 2} ${c.y + 8}h5`;
      doc.path(path).lineWidth(0.7).strokeColor(c.color).stroke();
      svg.push(`<path d="${path}" fill="none" stroke="${c.color}" stroke-width="0.7"/>`);
    }
  }
  svg.push("</svg>"); doc.end();
  const pdf = await finished;
  const png = await sharp(Buffer.from(svg.join(""))).png().toBuffer();
  return { pdf, png, model };
}
