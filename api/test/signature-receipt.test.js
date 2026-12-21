import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import jsQR from "jsqr";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { layoutSignatureReceipt, renderSignatureReceipt } from "../signature-receipt.js";

const lines = [{ name: "Falafel rulle", quantity: 2, unitPriceOre: 5000, discountOre: 1000, vatBasisPoints: 1200 }];

test("three 80mm training templates preserve server totals and review URL", async () => {
  const heights = [];
  for (const variant of ["minimal", "modern", "luxury"]) {
    const model = layoutSignatureReceipt({ variant, lines, method: "card", fulfilment: "pickup" });
    assert.equal(model.width, 226.77);
    assert.equal(model.totalOre, 9000);
    assert.equal(model.reviewUrl, "https://alibaba-restaurang.se/review");
    assert.ok(model.commands.some(command => command.type === "text" && command.value === "ÖVNING — EJ KVITTO"));
    heights.push(model.height);
    const { pdf, png } = await renderSignatureReceipt({ variant, lines, method: "card", fulfilment: "pickup" });
    assert.equal(pdf.toString("ascii", 0, 4), "%PDF");
    const document = await getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise;
    assert.equal(document.numPages, 1);
    const page = await document.getPage(1);
    assert.ok(Math.abs(page.view[2] - 226.77) < 0.1);
    assert.ok(Math.abs(page.view[3] - model.height) < 0.1);
    const pdfText = (await page.getTextContent()).items.map(item => item.str).join(" ");
    assert.match(pdfText, /ÖVNING — EJ KVITTO/);
    assert.match(pdfText, /Hur var ditt besök/);
    await document.destroy();
    assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a");
    const image = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(jsQR(new Uint8ClampedArray(image.data), image.info.width, image.info.height)?.data, model.reviewUrl);
  }
  assert.equal(new Set(heights).size, 3);
  assert.throws(() => layoutSignatureReceipt({ variant: "minimal", lines, brand: { reviewUrl: "http://local.invalid/review" } }));
  assert.ok(layoutSignatureReceipt({ variant: "minimal", lines: [...lines, ...lines], method: "card", fulfilment: "pickup" }).height > heights[0]);
  const longName = "Super Ali Baba Pizza med extra mycket valfri topping";
  const wrapped = layoutSignatureReceipt({ variant: "minimal", lines: [{ ...lines[0], name: longName }] });
  assert.ok(wrapped.height > heights[0]);
  assert.ok(wrapped.commands.filter(command => command.type === "text" && command.bold && longName.includes(command.value)).length >= 2);
  const custom = layoutSignatureReceipt({ variant: "minimal", lines, brand: { colors: { accent: "#123456" }, texts: { reviewTitle: "Dela din upplevelse" } } });
  assert.ok(custom.commands.some(command => command.type === "text" && command.value === "Dela din upplevelse"));
  assert.throws(() => layoutSignatureReceipt({ variant: "minimal", lines, brand: { colors: { accent: "red" } } }));
});

test("luxury footer uses the original brand, readable review URL, and a digital PDF link", async () => {
  const model = layoutSignatureReceipt({ variant: "luxury", thermal: false, lines, method: "card", fulfilment: "pickup" });
  const values = model.commands.filter(command => command.type === "text").map(command => command.value);
  assert.ok(values.includes("Utvecklat av"));
  assert.ok(values.includes("BlueMind"));
  assert.ok(values.includes("bluemindwebservice.com"));
  assert.ok(!values.includes("Powered by"));
  assert.ok(!values.includes("Skanna och dela din upplevelse med oss."));
  assert.equal(model.commands.find(command => command.type === "reviewLink")?.value, "alibaba-restaurang.se/review");
  assert.equal(model.commands.find(command => command.type === "reviewLink")?.href, model.reviewUrl);
  assert.equal(model.commands.find(command => command.type === "image" && command.name === "alibaba")?.w, 58);
  const { pdf } = await renderSignatureReceipt({ variant: "luxury", thermal: false, lines, method: "card", fulfilment: "pickup" });
  const document = await getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise;
  const page = await document.getPage(1);
  const links = await page.getAnnotations();
  assert.ok(links.some(link => link.url === model.reviewUrl));
  await document.destroy();
});
