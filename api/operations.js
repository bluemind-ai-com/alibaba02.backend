import express from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { hash, passwordHash, passwordMatches } from "./store.js";
import { initializeOrderWorkflow, registerOrderRoutes } from "./order-workflow.js";

const sessionMs = 8 * 60 * 60 * 1000;
const credentials = z.object({ email: z.email().max(160).transform(value => value.toLowerCase()), password: z.string().min(12).max(128) }).strict();
const deny = (res, status, message) => res.status(status).json({ error: message });

export function initializeOperations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS operational_accounts (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('customer','staff','driver','manager')),
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS operational_sessions (
      token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES operational_accounts(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS customer_profiles (
      id INTEGER PRIMARY KEY, account_id INTEGER UNIQUE REFERENCES operational_accounts(id),
      display_name TEXT NOT NULL, phone TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS employee_profiles (
      id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL UNIQUE REFERENCES operational_accounts(id),
      display_name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS product_categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS operational_products (
      id TEXT PRIMARY KEY, category_id TEXT NOT NULL REFERENCES product_categories(id), name TEXT NOT NULL,
      price_ore INTEGER NOT NULL CHECK(price_ore >= 0), currency TEXT NOT NULL DEFAULT 'SEK' CHECK(currency = 'SEK'),
      available INTEGER NOT NULL DEFAULT 1 CHECK(available IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS operational_orders (
      id TEXT PRIMARY KEY, customer_id INTEGER REFERENCES customer_profiles(id),
      status TEXT NOT NULL CHECK(status IN ('new','preparing','ready','dispatched','delivered','completed','rejected','cancelled')),
      fulfilment TEXT NOT NULL CHECK(fulfilment IN ('dine_in','pickup','delivery')),
      total_ore INTEGER NOT NULL CHECK(total_ore >= 0), currency TEXT NOT NULL DEFAULT 'SEK' CHECK(currency = 'SEK'),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS operational_order_items (
      id INTEGER PRIMARY KEY, order_id TEXT NOT NULL REFERENCES operational_orders(id) ON DELETE RESTRICT,
      product_id TEXT REFERENCES operational_products(id), product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0), unit_price_ore INTEGER NOT NULL CHECK(unit_price_ore >= 0),
      options_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS operational_order_status_events (
      id INTEGER PRIMARY KEY, order_id TEXT NOT NULL REFERENCES operational_orders(id) ON DELETE RESTRICT,
      status TEXT NOT NULL, actor_account_id INTEGER REFERENCES operational_accounts(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS operational_payments (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES operational_orders(id) ON DELETE RESTRICT,
      provider TEXT, provider_reference TEXT, status TEXT NOT NULL CHECK(status IN ('pending','authorized','paid','failed','refunded')),
      amount_ore INTEGER NOT NULL CHECK(amount_ore >= 0), currency TEXT NOT NULL DEFAULT 'SEK' CHECK(currency = 'SEK'),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS operational_deliveries (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES operational_orders(id) ON DELETE RESTRICT,
      driver_account_id INTEGER REFERENCES operational_accounts(id), status TEXT NOT NULL CHECK(status IN ('ready','picked','en_route','delivered')),
      address TEXT NOT NULL, contact_phone TEXT, instructions TEXT, ready_at TEXT, delivered_at TEXT
    );
    CREATE TABLE IF NOT EXISTS operational_audit (
      id INTEGER PRIMARY KEY, actor_account_id INTEGER REFERENCES operational_accounts(id),
      action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS operational_orders_customer_idx ON operational_orders(customer_id, created_at);
    CREATE INDEX IF NOT EXISTS operational_orders_status_idx ON operational_orders(status, created_at);
    CREATE INDEX IF NOT EXISTS operational_deliveries_driver_idx ON operational_deliveries(driver_account_id, status);
    CREATE INDEX IF NOT EXISTS operational_sessions_expiry_idx ON operational_sessions(expires_at);
  `);
  initializeOrderWorkflow(db);
}

// Account provisioning is a trusted server operation, never a public signup route.
export async function provisionOperationalAccount(db, { email, password, role }) {
  const input = credentials.extend({ role: z.enum(["customer", "staff", "driver", "manager"]) }).parse({ email, password, role });
  const result = db.prepare("INSERT INTO operational_accounts(email,password_hash,role) VALUES(?,?,?)")
    .run(input.email, await passwordHash(input.password), input.role);
  return Number(result.lastInsertRowid);
}

export function createOperationsRouter(db, { origins = [] } = {}) {
  initializeOperations(db);
  const router = express.Router();
  router.use((req, res, next) => {
    const origin = req.get("origin");
    if (origin && origins.includes(origin)) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (req.method === "OPTIONS") return origin && origins.includes(origin) ? res.sendStatus(204) : res.sendStatus(403);
    next();
  });
  router.use(rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false }));
  const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false });
  router.post("/auth/login", loginLimit, async (req, res) => {
    const input = credentials.parse(req.body);
    const account = db.prepare("SELECT id,email,password_hash,role FROM operational_accounts WHERE email=? AND active=1").get(input.email);
    const valid = await passwordMatches(input.password, account?.password_hash ?? await passwordHash("invalid-password-placeholder"));
    if (!account || !valid) {
      db.prepare("INSERT INTO operational_audit(action) VALUES('login_failed')").run();
      return deny(res, 401, "Invalid credentials");
    }
    const token = randomBytes(32).toString("hex");
    db.prepare("DELETE FROM operational_sessions WHERE expires_at <= ?").run(Date.now());
    db.prepare("INSERT INTO operational_sessions(token_hash,account_id,expires_at) VALUES(?,?,?)")
      .run(hash(token), account.id, Date.now() + sessionMs);
    db.prepare("INSERT INTO operational_audit(actor_account_id,action) VALUES(?,'login')").run(account.id);
    res.json({ token, expiresInSeconds: sessionMs / 1000, user: { id: account.id, email: account.email, role: account.role } });
  });
  router.use((req, res, next) => {
    const token = req.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!token) return deny(res, 401, "Authentication required");
    req.operator = db.prepare(`SELECT a.id,a.email,a.role FROM operational_sessions s
      JOIN operational_accounts a ON a.id=s.account_id
      WHERE s.token_hash=? AND s.expires_at>? AND a.active=1`).get(hash(token), Date.now());
    if (!req.operator) return deny(res, 401, "Authentication required");
    req.operatorTokenHash = hash(token);
    next();
  });
  const roles = (...allowed) => (req, res, next) => allowed.includes(req.operator.role) ? next() : deny(res, 403, "Forbidden");
  router.get("/auth/me", (req, res) => res.json({ user: req.operator }));
  router.post("/auth/logout", (req, res) => {
    db.prepare("DELETE FROM operational_sessions WHERE token_hash=?").run(req.operatorTokenHash);
    db.prepare("INSERT INTO operational_audit(actor_account_id,action) VALUES(?,'logout')").run(req.operator.id);
    res.json({ success: true });
  });
  registerOrderRoutes(router, db, roles);
  return router;
}
