import { z } from "zod";
import { makeTrainingReceiptPdf } from "./receipt-pdf.js";
import { renderSignatureReceipt } from "./signature-receipt.js";

const trainingInput = z.object({
  fulfilment: z.enum(["dine_in", "pickup", "delivery"]),
  method: z.enum(["cash", "card", "swish"]),
  lines: z.array(z.object({
    name: z.string().trim().min(1).max(100),
    quantity: z.number().int().min(1).max(100),
    unitPriceOre: z.number().int().min(0).max(10_000_000),
    discountOre: z.number().int().min(0).max(10_000_000).default(0),
    vatBasisPoints: z.union([z.literal(600), z.literal(1200), z.literal(2500)]),
  }).strict()).min(1).max(30),
}).strict();

export function registerReceiptRoutes({ route, pool, trustedMutation, deny, mockAllowed }) {
  for (const format of ["png", "pdf"]) route("get", `/kiosk/test-orders/:id/receipt.${format}`, ["staff", "manager"], async (req, res) => {
    if (!mockAllowed(req)) throw deny(403, "Test mode is not available for this operator");
    const id = z.uuid().parse(req.params.id);
    const row = (await pool.query(`SELECT id,account_id,order_number,payment_method,fulfilment,lines,total_ore,created_at
      FROM customer_mock_orders WHERE id=$1 AND order_source='kassasystem' AND mock_payment_status='succeeded'`, [id])).rows[0];
    if (!row || (req.operator.role !== "manager" && row.account_id !== req.operator.id)) throw deny(404, "Test order not found");
    const lines = z.array(z.object({ name: z.string().min(1).max(160), quantity: z.number().int().min(1).max(99),
      unitPriceOre: z.number().int().min(0).max(1_000_000), options: z.array(z.string()).optional() }).passthrough()).min(1).max(50).parse(row.lines)
      .map(line => ({ name: line.name, quantity: line.quantity, unitPriceOre: line.unitPriceOre,
        discountOre: 0, vatBasisPoints: 1200, extras: line.options ?? [] }));
    const { pdf, png, model } = await renderSignatureReceipt({ variant: "luxury", thermal: format === "png", lines,
      method: row.payment_method, fulfilment: row.fulfilment, at: new Date(row.created_at), orderNumber: `#${String(row.order_number).padStart(2, "0")}` });
    if (model.totalOre !== Number(row.total_ore)) throw deny(409, "Test receipt total does not match the saved order");
    res.set("Cache-Control", "private, no-store");
    res.set("Content-Type", format === "png" ? "image/png" : "application/pdf");
    res.set("Content-Disposition", `inline; filename="OVNING_${row.order_number}.${format}"`);
    res.send(format === "png" ? png : pdf);
  });
  route("get", "/receipts/status", ["manager"], async (_req, res) => {
    const settings = (await pool.query("SELECT legal_name IS NOT NULL AS legal_name,organisation_number IS NOT NULL AS organisation_number,sales_address IS NOT NULL AS sales_address,control_system_verified_at IS NOT NULL AS certified_control,live_issuance_enabled FROM receipt_merchant_settings WHERE restaurant_id='alibaba'")).rows[0];
    res.json({ liveIssuanceEnabled: false, settings: settings ?? null, note: "No certified control or verified payment adapter is connected" });
  });
  route("get", "/receipts", ["manager"], async (_req, res) => {
    const rows = (await pool.query("SELECT id,receipt_number,kind,order_id,issued_at,total_ore,currency FROM receipts WHERE restaurant_id='alibaba' ORDER BY receipt_number DESC LIMIT 100")).rows;
    res.json({ receipts: rows });
  });
  route("get", "/receipts/:id", ["manager"], async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const row = (await pool.query("SELECT id,receipt_number,kind,order_id,payment_id,original_receipt_id,issued_at,register_id,legal_name,organisation_number,sales_address,control_system_serial,payment_method,total_ore,discount_ore,vat_ore,vat_breakdown FROM receipts WHERE id=$1 AND restaurant_id='alibaba'", [id])).rows[0];
    if (!row) throw deny(404, "Receipt not found");
    const items = (await pool.query("SELECT product_id,name,quantity,unit_price_ore,discount_ore,payable_ore,vat_basis_points,vat_ore FROM receipt_items WHERE receipt_id=$1 ORDER BY id", [id])).rows;
    res.json({ receipt: row, items });
  });
  route("post", "/receipts/training-preview", ["manager"], async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Trusted origin and JSON content type required");
    const input = trainingInput.parse(req.body);
    const pdf = await makeTrainingReceiptPdf(input);
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", 'attachment; filename="OVNING_EJ_KVITTO.pdf"');
    res.send(pdf);
  });
}
