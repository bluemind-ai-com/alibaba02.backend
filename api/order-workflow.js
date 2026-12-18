import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const orderInput = z.object({
  fulfilment: z.enum(["dine_in", "pickup", "delivery"]),
  customerName: z.string().trim().min(1).max(100).optional(),
  items: z.array(z.object({
    productId: id, quantity: z.number().int().min(1).max(99),
    optionIds: z.array(id).max(20).default([]),
  }).strict()).min(1).max(50),
  delivery: z.object({
    address: z.string().trim().min(5).max(300),
    contactPhone: z.string().trim().min(5).max(40),
    instructions: z.string().trim().max(500).default(""),
  }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.fulfilment === "delivery" && !value.delivery) ctx.addIssue({ code: "custom", path: ["delivery"], message: "Delivery details are required" });
  if (value.fulfilment !== "delivery" && value.delivery) ctx.addIssue({ code: "custom", path: ["delivery"], message: "Delivery details are not applicable" });
});

class WorkflowError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new WorkflowError(status, message); };
const now = () => new Date().toISOString();
function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try { const result = work(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
const orderRow = (db, orderId) => db.prepare(`
  SELECT o.*, n.number AS order_number, c.display_name AS customer_name,
    (SELECT status FROM operational_payments WHERE order_id=o.id ORDER BY created_at DESC LIMIT 1) AS payment_status
  FROM operational_orders o
  LEFT JOIN operational_order_numbers n ON n.order_id=o.id
  LEFT JOIN customer_profiles c ON c.id=o.customer_id WHERE o.id=?
`).get(orderId);
const requireOrder = (db, orderId) => orderRow(db, orderId) ?? fail(404, "Order not found");
function event(db, orderId, status, actorId, at) {
  db.prepare("INSERT INTO operational_order_status_events(order_id,status,actor_account_id,created_at) VALUES(?,?,?,?)")
    .run(orderId, status, actorId, at);
  db.prepare("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id,created_at) VALUES(?,'order_status','order',?,?)")
    .run(actorId, orderId, at);
}
function orderDetails(db, orderId) {
  const order = requireOrder(db, orderId);
  const items = db.prepare("SELECT id,product_id,product_name,quantity,unit_price_ore FROM operational_order_items WHERE order_id=? ORDER BY id").all(orderId);
  for (const item of items) item.options = db.prepare("SELECT option_id,option_name,unit_price_ore FROM operational_order_item_options WHERE item_id=? ORDER BY id").all(item.id);
  const delivery = db.prepare(`SELECT id,status,address,contact_phone,instructions,driver_account_id,ready_at,delivered_at
    FROM operational_deliveries WHERE order_id=?`).get(orderId) ?? null;
  return { ...order, items, delivery, events: db.prepare("SELECT status,created_at FROM operational_order_status_events WHERE order_id=? ORDER BY id").all(orderId) };
}

export function initializeOrderWorkflow(db) {
  const columns = new Set(db.prepare("PRAGMA table_info(operational_orders)").all().map(row => row.name));
  for (const [name, type] of Object.entries({
    accepted_at: "TEXT", preparation_minutes: "INTEGER", preparation_ends_at: "TEXT",
    prepared_at: "TEXT", delivered_at: "TEXT",
  })) if (!columns.has(name)) db.exec(`ALTER TABLE operational_orders ADD COLUMN ${name} ${type}`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS operational_product_options (
      id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES operational_products(id),
      name TEXT NOT NULL, price_ore INTEGER NOT NULL CHECK(price_ore >= 0),
      available INTEGER NOT NULL DEFAULT 1 CHECK(available IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS operational_order_item_options (
      id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES operational_order_items(id) ON DELETE RESTRICT,
      option_id TEXT REFERENCES operational_product_options(id), option_name TEXT NOT NULL,
      unit_price_ore INTEGER NOT NULL CHECK(unit_price_ore >= 0)
    );
    CREATE TABLE IF NOT EXISTS operational_order_numbers (
      number INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL UNIQUE REFERENCES operational_orders(id)
    );
    CREATE TABLE IF NOT EXISTS operational_order_requests (
      account_id INTEGER NOT NULL REFERENCES operational_accounts(id), request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, order_id TEXT NOT NULL UNIQUE REFERENCES operational_orders(id),
      PRIMARY KEY(account_id,request_key)
    );
    CREATE INDEX IF NOT EXISTS operational_items_order_idx ON operational_order_items(order_id);
    CREATE INDEX IF NOT EXISTS operational_events_order_idx ON operational_order_status_events(order_id,id);
    CREATE INDEX IF NOT EXISTS operational_payments_order_idx ON operational_payments(order_id,created_at);
  `);
}

export function registerOrderRoutes(router, db, roles) {
  router.get("/catalog", roles("customer", "staff", "manager"), (req, res) => {
    const products = db.prepare(`SELECT id,category_id,name,price_ore,currency,available FROM operational_products
      ${req.operator.role === "customer" ? "WHERE available=1" : ""} ORDER BY category_id,name`).all();
    for (const product of products) product.options = db.prepare(`SELECT id,name,price_ore FROM operational_product_options
      WHERE product_id=? ${req.operator.role === "customer" ? "AND available=1" : ""} ORDER BY name`).all(product.id);
    res.json({ products });
  });
  router.post("/orders", roles("customer", "staff", "manager"), (req, res) => {
    const key = req.get("idempotency-key");
    if (!key || !/^[a-zA-Z0-9_-]{16,100}$/.test(key)) return res.status(400).json({ error: "A valid Idempotency-Key is required" });
    const input = orderInput.parse(req.body);
    const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const result = transaction(db, () => {
      const previous = db.prepare("SELECT order_id,fingerprint FROM operational_order_requests WHERE account_id=? AND request_key=?")
        .get(req.operator.id, key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail(409, "Idempotency key already used for a different order");
        return { order: orderDetails(db, previous.order_id), existing: true };
      }
      let customerId;
      if (req.operator.role === "customer") {
        const profile = db.prepare("SELECT id FROM customer_profiles WHERE account_id=?").get(req.operator.id);
        if (!profile) fail(409, "Customer profile is required");
        customerId = profile.id;
      } else if (input.customerName) {
        customerId = Number(db.prepare("INSERT INTO customer_profiles(display_name) VALUES(?)").run(input.customerName).lastInsertRowid);
      }
      const priced = input.items.map(item => {
        const product = db.prepare("SELECT id,name,price_ore FROM operational_products WHERE id=? AND available=1").get(item.productId);
        if (!product) fail(400, "Product is unavailable");
        if (new Set(item.optionIds).size !== item.optionIds.length) fail(400, "Duplicate option");
        const options = item.optionIds.map(optionId => {
          const option = db.prepare("SELECT id,name,price_ore FROM operational_product_options WHERE id=? AND product_id=? AND available=1").get(optionId, product.id);
          if (!option) fail(400, "Option is unavailable for this product");
          return option;
        });
        return { product, options, quantity: item.quantity };
      });
      const total = priced.reduce((sum, item) => sum + (item.product.price_ore + item.options.reduce((n, option) => n + option.price_ore, 0)) * item.quantity, 0);
      if (!Number.isSafeInteger(total) || total > 100_000_000) fail(400, "Order total exceeds limit");
      const orderId = randomUUID(), at = now();
      db.prepare(`INSERT INTO operational_orders(id,customer_id,status,fulfilment,total_ore,created_at,updated_at)
        VALUES(?,?,'new',?,?,?,?)`).run(orderId, customerId ?? null, input.fulfilment, total, at, at);
      db.prepare("INSERT INTO operational_order_numbers(order_id) VALUES(?)").run(orderId);
      for (const item of priced) {
        const itemId = Number(db.prepare(`INSERT INTO operational_order_items(order_id,product_id,product_name,quantity,unit_price_ore)
          VALUES(?,?,?,?,?)`).run(orderId, item.product.id, item.product.name, item.quantity, item.product.price_ore).lastInsertRowid);
        for (const option of item.options) db.prepare(`INSERT INTO operational_order_item_options(item_id,option_id,option_name,unit_price_ore)
          VALUES(?,?,?,?)`).run(itemId, option.id, option.name, option.price_ore);
      }
      if (input.delivery) db.prepare(`INSERT INTO operational_deliveries(id,order_id,status,address,contact_phone,instructions)
        VALUES(?,?,'ready',?,?,?)`).run(randomUUID(), orderId, input.delivery.address, input.delivery.contactPhone, input.delivery.instructions);
      db.prepare("INSERT INTO operational_payments(id,order_id,status,amount_ore) VALUES(?,?,'pending',?)").run(randomUUID(), orderId, total);
      db.prepare("INSERT INTO operational_order_requests(account_id,request_key,fingerprint,order_id) VALUES(?,?,?,?)")
        .run(req.operator.id, key, fingerprint, orderId);
      event(db, orderId, "new", req.operator.id, at);
      return { order: orderDetails(db, orderId), existing: false };
    });
    res.status(result.existing ? 200 : 201).json(result.order);
  });
  router.get("/orders", roles("staff", "manager"), (req, res) => res.json({ orders: db.prepare(`
    SELECT o.id,n.number AS order_number,o.status,o.fulfilment,o.total_ore,o.currency,o.created_at,
      o.preparation_minutes,o.preparation_ends_at FROM operational_orders o
    LEFT JOIN operational_order_numbers n ON n.order_id=o.id ORDER BY o.created_at DESC,o.rowid DESC LIMIT 100
  `).all() }));
  router.get("/my/orders", roles("customer"), (req, res) => res.json({ orders: db.prepare(`
    SELECT o.id,n.number AS order_number,o.status,o.fulfilment,o.total_ore,o.currency,o.created_at FROM operational_orders o
    JOIN customer_profiles c ON c.id=o.customer_id LEFT JOIN operational_order_numbers n ON n.order_id=o.id
    WHERE c.account_id=? ORDER BY o.created_at DESC,o.rowid DESC LIMIT 100
  `).all(req.operator.id) }));
  router.get("/orders/:id", (req, res) => {
    const order = requireOrder(db, req.params.id);
    if (req.operator.role === "driver" || (req.operator.role === "customer" &&
      !db.prepare("SELECT 1 FROM customer_profiles WHERE id=? AND account_id=?").get(order.customer_id, req.operator.id))) fail(403, "Forbidden");
    res.json(orderDetails(db, order.id));
  });
  function changeOrder(req, expected, target, extra = {}) {
    return transaction(db, () => {
      const order = requireOrder(db, req.params.id);
      if (req.operator.role === "customer" &&
        (!db.prepare("SELECT 1 FROM customer_profiles WHERE id=? AND account_id=?").get(order.customer_id, req.operator.id) || target !== "cancelled")) fail(403, "Forbidden");
      if (order.status !== expected) fail(409, "Invalid order transition");
      if (target === "completed" && order.fulfilment === "delivery") fail(409, "Delivery must be completed by its driver");
      if (target === "cancelled" && db.prepare("SELECT 1 FROM operational_payments WHERE order_id=? AND status IN ('authorized','paid')").get(order.id)) fail(409, "Paid orders require a separate refund workflow");
      const at = now();
      db.prepare(`UPDATE operational_orders SET status=?,updated_at=?,accepted_at=COALESCE(?,accepted_at),
        preparation_minutes=COALESCE(?,preparation_minutes),preparation_ends_at=COALESCE(?,preparation_ends_at),
        prepared_at=COALESCE(?,prepared_at) WHERE id=? AND status=?`)
        .run(target, at, extra.acceptedAt ?? null, extra.minutes ?? null, extra.endsAt ?? null, extra.preparedAt ?? null, order.id, expected);
      if (target === "ready" && order.fulfilment === "delivery") db.prepare("UPDATE operational_deliveries SET ready_at=? WHERE order_id=?").run(at, order.id);
      event(db, order.id, target, req.operator.id, at);
      return orderDetails(db, order.id);
    });
  }
  router.post("/orders/:id/accept", roles("staff", "manager"), (req, res) => {
    const { preparationMinutes } = z.object({ preparationMinutes: z.number().int().min(1).max(240) }).strict().parse(req.body);
    const acceptedAt = now();
    res.json(changeOrder(req, "new", "preparing", {
      acceptedAt, minutes: preparationMinutes, endsAt: new Date(Date.parse(acceptedAt) + preparationMinutes * 60_000).toISOString(),
    }));
  });
  router.post("/orders/:id/ready", roles("staff", "manager"), (req, res) => res.json(changeOrder(req, "preparing", "ready", { preparedAt: now() })));
  router.post("/orders/:id/complete", roles("staff", "manager"), (req, res) => res.json(changeOrder(req, "ready", "completed")));
  router.post("/orders/:id/cancel", roles("customer", "staff", "manager"), (req, res) => {
    const order = requireOrder(db, req.params.id);
    if (req.operator.role === "customer" &&
      !db.prepare("SELECT 1 FROM customer_profiles WHERE id=? AND account_id=?").get(order.customer_id, req.operator.id)) fail(403, "Forbidden");
    if (req.operator.role === "customer" && order.status !== "new") fail(409, "Customer cancellation is only available before acceptance");
    if (!["new", "preparing", "ready"].includes(order.status)) fail(409, "Invalid order transition");
    res.json(changeOrder(req, order.status, "cancelled"));
  });
  router.post("/orders/:id/assign-driver", roles("staff", "manager"), (req, res) => {
    const { driverAccountId } = z.object({ driverAccountId: z.number().int().positive() }).strict().parse(req.body);
    const result = transaction(db, () => {
      const order = requireOrder(db, req.params.id);
      if (order.status !== "ready" || order.fulfilment !== "delivery") fail(409, "Only a ready delivery can be assigned");
      if (!db.prepare("SELECT 1 FROM operational_accounts WHERE id=? AND role='driver' AND active=1").get(driverAccountId)) fail(400, "Driver is unavailable");
      const delivery = db.prepare("SELECT id,driver_account_id FROM operational_deliveries WHERE order_id=?").get(order.id);
      if (!delivery) fail(409, "Delivery record is missing");
      if (delivery.driver_account_id && delivery.driver_account_id !== driverAccountId) fail(409, "Delivery is already assigned");
      db.prepare("UPDATE operational_deliveries SET driver_account_id=? WHERE id=?").run(driverAccountId, delivery.id);
      db.prepare("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES(?,'assign_driver','delivery',?)")
        .run(req.operator.id, delivery.id);
      return delivery.id;
    });
    res.json({ deliveryId: result, driverAccountId });
  });
  router.get("/my/deliveries", roles("driver"), (req, res) => res.json({ deliveries: db.prepare(`
    SELECT d.id,d.order_id,d.status,d.address,d.contact_phone,d.instructions,d.ready_at,d.delivered_at
    FROM operational_deliveries d JOIN operational_orders o ON o.id=d.order_id
    WHERE d.driver_account_id=? AND o.status IN ('ready','dispatched','delivered')
    ORDER BY d.ready_at DESC LIMIT 100
  `).all(req.operator.id) }));
  function deliveryTransition(req, expected, target, orderTarget) {
    return transaction(db, () => {
      const delivery = db.prepare(`SELECT d.*,o.status AS order_status FROM operational_deliveries d
        JOIN operational_orders o ON o.id=d.order_id WHERE d.id=? AND d.driver_account_id=?`).get(req.params.id, req.operator.id);
      if (!delivery) fail(404, "Delivery not found");
      if (delivery.status !== expected || delivery.order_status !== (expected === "ready" ? "ready" : "dispatched")) fail(409, "Invalid delivery transition");
      const at = now();
      db.prepare("UPDATE operational_deliveries SET status=?,delivered_at=COALESCE(?,delivered_at) WHERE id=? AND status=?")
        .run(target, target === "delivered" ? at : null, delivery.id, expected);
      if (orderTarget) {
        db.prepare("UPDATE operational_orders SET status=?,updated_at=?,delivered_at=COALESCE(?,delivered_at) WHERE id=? AND status=?")
          .run(orderTarget, at, orderTarget === "delivered" ? at : null, delivery.order_id, delivery.order_status);
        event(db, delivery.order_id, orderTarget, req.operator.id, at);
      }
      db.prepare("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id,created_at) VALUES(?,?,?,?,?)")
        .run(req.operator.id, `delivery_${target}`, "delivery", delivery.id, at);
      return db.prepare("SELECT id,order_id,status,ready_at,delivered_at FROM operational_deliveries WHERE id=?").get(delivery.id);
    });
  }
  router.post("/deliveries/:id/pickup", roles("driver"), (req, res) => res.json(deliveryTransition(req, "ready", "picked", "dispatched")));
  router.post("/deliveries/:id/en-route", roles("driver"), (req, res) => res.json(deliveryTransition(req, "picked", "en_route")));
  router.post("/deliveries/:id/deliver", roles("driver"), (req, res) => res.json(deliveryTransition(req, "en_route", "delivered", "delivered")));
  router.get("/analytics/sales", roles("manager"), (req, res) => {
    const summary = db.prepare(`SELECT COUNT(DISTINCT o.id) AS orders,COALESCE(SUM(o.total_ore),0) AS sales_ore
      FROM operational_orders o WHERE o.status IN ('completed','delivered')
      AND EXISTS(SELECT 1 FROM operational_payments p WHERE p.order_id=o.id AND p.status='paid')`).get();
    const products = db.prepare(`SELECT i.product_id,i.product_name,SUM(i.quantity) AS quantity,
      SUM((i.unit_price_ore+COALESCE((SELECT SUM(x.unit_price_ore) FROM operational_order_item_options x WHERE x.item_id=i.id),0))*i.quantity) AS sales_ore
      FROM operational_order_items i JOIN operational_orders o ON o.id=i.order_id
      WHERE o.status IN ('completed','delivered')
      AND EXISTS(SELECT 1 FROM operational_payments p WHERE p.order_id=o.id AND p.status='paid')
      GROUP BY i.product_id,i.product_name ORDER BY quantity DESC`).all();
    res.json({ ...summary, products, currency: "SEK", scope: "paid_finalized_orders" });
  });
  router.use((error, req, res, next) => error instanceof WorkflowError
    ? res.status(error.status).json({ error: error.message }) : next(error));
}
