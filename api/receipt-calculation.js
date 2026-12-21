const rates = new Set([600, 1200, 2500]);

export function calculateReceipt(lines) {
  if (!Array.isArray(lines) || lines.length === 0) throw new Error("Receipt lines are required");
  const tax = new Map();
  let totalOre = 0;
  let discountOre = 0;
  const items = lines.map((line) => {
    const { name, quantity, unitPriceOre, discountOre: discount = 0, vatBasisPoints } = line;
    if (typeof name !== "string" || !name.trim() || !Number.isSafeInteger(quantity) || quantity < 1 ||
      !Number.isSafeInteger(unitPriceOre) || unitPriceOre < 0 || !Number.isSafeInteger(discount) || discount < 0 ||
      !rates.has(vatBasisPoints)) throw new Error("Invalid receipt line or unapproved VAT classification");
    const grossOre = quantity * unitPriceOre;
    if (!Number.isSafeInteger(grossOre) || discount > grossOre) throw new Error("Invalid receipt line amount");
    const payableOre = grossOre - discount;
    const vatOre = Math.round(payableOre * vatBasisPoints / (10_000 + vatBasisPoints));
    const previous = tax.get(vatBasisPoints) ?? { vatBasisPoints, grossOre: 0, vatOre: 0 };
    previous.grossOre += payableOre;
    previous.vatOre += vatOre;
    tax.set(vatBasisPoints, previous);
    totalOre += payableOre;
    discountOre += discount;
    return { name: name.trim(), quantity, unitPriceOre, discountOre: discount, vatBasisPoints, payableOre, vatOre };
  });
  if (![totalOre, discountOre].every(Number.isSafeInteger)) throw new Error("Receipt amount exceeds safe integer range");
  return { items, totalOre, discountOre, tax: [...tax.values()].sort((a, b) => a.vatBasisPoints - b.vatBasisPoints),
    vatOre: [...tax.values()].reduce((sum, group) => sum + group.vatOre, 0) };
}
