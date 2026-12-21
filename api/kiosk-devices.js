import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { renderSignatureReceipt } from "./signature-receipt.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const orderInput = z.object({
  requestId: z.uuid(),
  method: z.enum(["cash", "card", "swish"]),
  fulfilment: z.enum(["dine_in", "pickup"]),
  items: z.array(z.object({ productId: z.string().min(1), quantity: z.number().int().min(1).max(100),
    optionIds: z.array(z.string()).default([]) }).strict()).min(1).max(50),
}).strict();

export function registerKioskDeviceRoutes({ app, route, pool, transaction, deny, mockAllowed, priceCatalogItems, mockDetails }) {
  route("post", "/kiosk/devices", ["manager"], async (req, res) => {
    if (req.get("origin") || !req.is("application/json") || !mockAllowed(req)) throw deny(403, "Forbidden");
    const { name } = z.object({ name: z.string().trim().min(1).max(100) }).strict().parse(req.body);
    const id = randomUUID();
    const secret = randomBytes(32).toString("hex");
    await pool.query("INSERT INTO operational_kiosk_devices(id,name,secret_hash,provisioned_by) VALUES($1,$2,$3,$4)",
      [id, name, hash(secret), req.operator.id]);
    await pool.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'kiosk_device_enrolled','kiosk_device',$2)", [req.operator.id, id]);
    res.status(201).json({ id, secret });
  });
  route("delete", "/kiosk/devices/:id", ["manager"], async (req, res) => {
    if (req.get("origin")) throw deny(403, "Forbidden");
    const id = z.uuid().parse(req.params.id);
    const result = await pool.query("UPDATE operational_kiosk_devices SET active=false WHERE id=$1 AND provisioned_by=$2 AND active=true RETURNING id", [id, req.operator.id]);
    if (!result.rowCount) throw deny(404, "Device not found");
    await pool.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'kiosk_device_revoked','kiosk_device',$2)", [req.operator.id, id]);
    res.sendStatus(204);
  });

  const deviceRoute = (method, path, handler) => app[method](`/api/v1/kiosk/device${path}`, async (req, res, next) => {
    try {
      if (req.get("origin")) throw deny(403, "Forbidden");
      const id = z.uuid().safeParse(req.get("x-kiosk-id"));
      const secret = req.get("x-kiosk-secret");
      if (!id.success || !/^[a-f0-9]{64}$/.test(secret ?? "")) throw deny(401, "Device authentication required");
      const result = await pool.query(`SELECT d.id,d.provisioned_by,a.email,a.role FROM operational_kiosk_devices d
        JOIN operational_accounts a ON a.id=d.provisioned_by
        WHERE d.id=$1 AND d.secret_hash=$2 AND d.active=true AND a.active=true AND a.role='manager'`, [id.data, hash(secret)]);
      const device = result.rows[0];
      if (!device || !mockAllowed({ operator: device })) throw deny(401, "Device authentication required");
      req.device = device;
      await handler(req, res);
      await pool.query("UPDATE operational_kiosk_devices SET last_seen_at=now() WHERE id=$1", [device.id]);
    } catch (error) { next(error); }
  });

  deviceRoute("get", "/status", async (_req, res) => res.json({ ready: true, testMode: true }));
  deviceRoute("post", "/test-orders", async (req, res) => {
    if (!req.is("application/json")) throw deny(415, "JSON required");
    const input = orderInput.parse(req.body);
    const fingerprint = hash(JSON.stringify(input));
    const result = await transaction(pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`kiosk-device:${req.device.id}:${input.requestId}`]);
      const existing = (await db.query("SELECT id,request_fingerprint FROM customer_mock_orders WHERE kiosk_device_id=$1 AND request_id=$2",
        [req.device.id, input.requestId])).rows[0];
      if (existing) {
        if (existing.request_fingerprint !== fingerprint) throw deny(409, "Request ID belongs to another order");
        return { created: false, order: await mockDetails(db, existing.id) };
      }
      const { priced, total } = await priceCatalogItems(db, input.items);
      if (total < 1 || total > 10_000_000) throw deny(400, "Invalid test total");
      const lines = priced.map(line => ({ productKey: line.product.id, name: line.product.name, quantity: line.quantity,
        unitPriceOre: Number(line.product.price_ore) + line.options.reduce((sum, option) => sum + Number(option.price_ore), 0),
        options: line.options.map(option => option.name), selections: {} }));
      const id = randomUUID();
      const reference = `KTEST-${randomBytes(6).toString("hex").toUpperCase()}`;
      await db.query(`INSERT INTO customer_mock_orders(id,account_id,kiosk_device_id,request_id,request_fingerprint,reference,payment_method,fulfilment,lines,total_ore,order_source)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,'kassasystem')`, [id, req.device.provisioned_by, req.device.id, input.requestId,
        fingerprint, reference, input.method, input.fulfilment, JSON.stringify(lines), total]);
      await db.query("INSERT INTO customer_mock_order_events(order_id,actor_account_id,status) VALUES($1,$2,'new')", [id, req.device.provisioned_by]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'kiosk_test_order','mock_order',$2)", [req.device.provisioned_by, id]);
      return { created: true, order: await mockDetails(db, id) };
    });
    res.status(result.created ? 201 : 200).json({ order: { ...result.order, demoOnly: true, paymentStatus: "mock_succeeded" } });
  });
  deviceRoute("get", "/test-orders/:id/receipt.png", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const row = (await pool.query(`SELECT order_number,payment_method,fulfilment,lines,total_ore,created_at FROM customer_mock_orders
      WHERE id=$1 AND kiosk_device_id=$2 AND order_source='kassasystem' AND mock_payment_status='succeeded'`, [id, req.device.id])).rows[0];
    if (!row) throw deny(404, "Test receipt not found");
    const lines = z.array(z.object({ name: z.string().min(1).max(160), quantity: z.number().int().min(1).max(99),
      unitPriceOre: z.number().int().min(0).max(1_000_000), options: z.array(z.string()).optional() }).passthrough()).min(1).max(50).parse(row.lines)
      .map(line => ({ name: line.name, quantity: line.quantity, unitPriceOre: line.unitPriceOre,
        discountOre: 0, vatBasisPoints: 1200, extras: line.options ?? [] }));
    const { png, model } = await renderSignatureReceipt({ variant: "luxury", thermal: true, lines,
      method: row.payment_method, fulfilment: row.fulfilment, at: new Date(row.created_at),
      orderNumber: `#${String(row.order_number).padStart(2, "0")}` });
    if (model.totalOre !== Number(row.total_ore)) throw deny(409, "Test receipt total does not match the saved order");
    res.set("Cache-Control", "private, no-store");
    res.type("png").send(png);
  });
}
