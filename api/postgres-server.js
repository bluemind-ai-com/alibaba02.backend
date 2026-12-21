import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { Pool, types } from "pg";
import bcrypt from "bcryptjs";
import { OAuth2Client } from "google-auth-library";
import multer from "multer";
import sharp from "sharp";
import { z, ZodError } from "zod";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerMessagingRoutes } from "./messaging.js";
import { createMessagingSocketHub } from "./messaging-socket.js";
import { createMessagingPush } from "./messaging-push.js";
import { registerCatalogRoutes, seedCatalog } from "./catalog.js";
import { registerAnalyticsRoutes } from "./analytics.js";
import { registerAccountingRoutes } from "./accounting.js";
import { registerReceiptRoutes } from "./receipts.js";
import { registerKioskDeviceRoutes } from "./kiosk-devices.js";
import { registerReviewRoutes } from "./reviews.js";

types.setTypeParser(20, value => Number(value));
const sha = value => createHash("sha256").update(value).digest("hex");
const loginFailure = "Inloggningen misslyckades. F\u00f6rs\u00f6k igen.";
const refreshCookie = "__Host-alibaba_refresh";
const customerAccessSeconds = 900;
const dummyHash = "$2b$12$4Gwnp9E5VfI3wZpETdZN7ePz1r0dVX/cfyTbTmzN8KkLKup3ou1Ey";
const credentials = z.object({ email: z.email().max(160).transform(x => x.toLowerCase()), password: z.string().min(12).max(128) }).strict();
const registration = credentials.extend({ displayName: z.string().trim().min(1).max(100) });
const item = z.object({ productId: z.string().regex(/^[\w-]{1,80}$/), quantity: z.number().int().min(1).max(99), optionIds: z.array(z.string().regex(/^[\w-]{1,80}$/)).max(20).default([]) }).strict();
const cartLine = z.object({ productKey: z.string().regex(/^[\w:-]{1,100}$/), quantity: z.number().int().min(1).max(20), selections: z.record(z.string().regex(/^[\w-]{1,80}$/), z.array(z.string().regex(/^[\w-]{1,100}$/)).max(20)).refine(x => Object.keys(x).length <= 20) }).strict();
const cartMutation = z.discriminatedUnion("type", [
  z.object({ type: z.literal("add"), requestId: z.uuid(), line: cartLine }).strict(),
  z.object({ type: z.literal("replace"), requestId: z.uuid(), key: z.string().max(2000), line: cartLine }).strict(),
  z.object({ type: z.literal("setQuantity"), requestId: z.uuid(), key: z.string().max(2000), quantity: z.number().int().min(1).max(20) }).strict(),
  z.object({ type: z.literal("remove"), requestId: z.uuid(), key: z.string().max(2000) }).strict(),
  z.object({ type: z.literal("clear"), requestId: z.uuid() }).strict(),
]);
const mockPaymentInput = z.object({
  requestId: z.uuid(),
  method: z.enum(["swish", "apple", "google", "visa", "mastercard"]),
  fulfilment: z.enum(["dine_in", "pickup", "delivery"]),
  delivery: z.object({ address: z.string().trim().min(5).max(300), contactPhone: z.string().trim().min(5).max(40).optional(), instructions: z.string().trim().max(500).optional() }).strict().optional(),
  lines: z.array(z.object({
    productKey: z.string().regex(/^[\w:-]{1,100}$/),
    name: z.string().trim().min(1).max(160),
    quantity: z.number().int().min(1).max(20),
    unitPriceOre: z.number().int().min(0).max(1_000_000),
    options: z.array(z.string().max(160)).max(30),
    selections: z.record(z.string(), z.array(z.string())).refine(x => Object.keys(x).length <= 20),
  }).strict()).min(1).max(50),
}).strict().superRefine((value, ctx) => {
  if ((value.fulfilment === "delivery") !== Boolean(value.delivery)) ctx.addIssue({ code: "custom", path: ["delivery"], message: "Delivery details do not match fulfilment" });
});
const kioskTestOrderInput = z.object({
  requestId: z.uuid(),
  method: z.enum(["cash", "card", "swish"]),
  fulfilment: z.enum(["dine_in", "pickup"]),
  items: z.array(item).min(1).max(50),
}).strict();
const savedDeliveryAddress = z.object({
  street: z.string().trim().min(3).max(160).regex(/\d/),
  postalCode: z.string().trim().regex(/^\d{3}\s?\d{2}$/),
  city: z.string().trim().min(2).max(100),
  apartment: z.string().trim().max(30),
  floor: z.string().trim().max(30),
  locationType: z.enum(["apartment", "house", "workplace", "other"]),
  handoff: z.enum(["customer", "door"]),
}).strict();
const coordinatesInput = z.object({ latitude: z.number().finite().min(-90).max(90), longitude: z.number().finite().min(-180).max(180) }).strict();
const cartKey = line => JSON.stringify([line.productKey, Object.entries(line.selections).filter(([, values]) => values.length).sort(([a], [b]) => a.localeCompare(b)).map(([key, values]) => [key, [...values].sort()])]);
const orderInput = z.object({ fulfilment: z.enum(["dine_in", "pickup", "delivery"]), customerName: z.string().trim().min(1).max(100).optional(), items: z.array(item).min(1).max(50), delivery: z.object({ address: z.string().trim().min(5).max(300), contactPhone: z.string().trim().min(5).max(40), instructions: z.string().trim().max(500).default("") }).strict().optional() }).strict().superRefine((x, ctx) => {
  if ((x.fulfilment === "delivery") !== Boolean(x.delivery)) ctx.addIssue({ code: "custom", path: ["delivery"], message: "Delivery details do not match fulfilment" });
});
const uuid = z.uuid();
const one = async (db, sql, params = []) => (await db.query(sql, params)).rows[0];
const deny = (status, message) => Object.assign(new Error(message), { status });
const required = (row, message = "Order not found") => row ?? (() => { throw deny(404, message); })();
async function transaction(pool, fn) {
  const db = await pool.connect();
  try { await db.query("BEGIN"); const result = await fn(db); await db.query("COMMIT"); return result; }
  catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}
export async function migrate(pool) {
  await transaction(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(208946117)");
    await db.query("CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const version of [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24, 25]) {
      if (await one(db, "SELECT 1 FROM schema_migrations WHERE version=$1", [version])) continue;
      const name = { 1: "operations", 2: "google_identity", 4: "customer_support", 5: "customer_feedback", 6: "customer_avatar", 7: "customer_refresh", 8: "customer_cart", 9: "mock_payments", 10: "mock_order_lifecycle", 11: "mock_delivery", 12: "mock_payment_status", 13: "customer_delivery_address", 14: "shared_order_numbers", 15: "messaging", 16: "catalog_management", 17: "remove_test_catalog", 18: "analytics", 19: "accounting_reports", 21: "receipts", 22: "kiosk_test_orders", 23: "customer_reviews", 24: "login_throttle", 25: "kiosk_devices" }[version];
      await db.query(await readFile(new URL(`./postgres/${String(version).padStart(3, "0")}_${name}.sql`, import.meta.url), "utf8"));
      if (version === 16) await seedCatalog(db);
      await db.query("INSERT INTO schema_migrations(version) VALUES($1)", [version]);
    }
  });
}
async function details(db, orderId) {
  const order = required(await one(db, `SELECT o.*,c.display_name AS customer_name,
    (SELECT status FROM operational_payments WHERE order_id=o.id ORDER BY created_at DESC LIMIT 1) AS payment_status
    FROM operational_orders o LEFT JOIN customer_profiles c ON c.id=o.customer_id WHERE o.id=$1`, [orderId]));
  const items = (await db.query("SELECT id,product_id,product_name,quantity,unit_price_ore FROM operational_order_items WHERE order_id=$1 ORDER BY id", [orderId])).rows;
  for (const row of items) row.options = (await db.query("SELECT option_id,option_name,unit_price_ore FROM operational_order_item_options WHERE item_id=$1 ORDER BY id", [row.id])).rows;
  const delivery = await one(db, "SELECT id,status,address,contact_phone,instructions,driver_account_id,ready_at,delivered_at FROM operational_deliveries WHERE order_id=$1", [orderId]) ?? null;
  const events = (await db.query("SELECT status,created_at FROM operational_order_status_events WHERE order_id=$1 ORDER BY id", [orderId])).rows;
  return { ...order, items, delivery, events };
}
async function mockDetails(db, id) {
  return one(db, `SELECT m.id,m.reference,m.order_number,m.order_source,m.payment_method,m.mock_payment_status,m.fulfilment,m.lines,m.total_ore,m.delivery,m.status,m.created_at,
    m.accepted_at,m.preparation_minutes,m.preparation_ends_at,m.ready_at,m.picked_at,m.en_route_at,m.delivered_at,
    CASE WHEN m.order_source='kassasystem' THEN 'Kassasystem' ELSE c.display_name END AS customer_name,
    CASE WHEN m.order_source='kassasystem' THEN NULL ELSE a.email END AS customer_email
    FROM customer_mock_orders m JOIN operational_accounts a ON a.id=m.account_id
    LEFT JOIN customer_profiles c ON c.account_id=a.id WHERE m.id=$1`, [id]);
}
async function event(db, id, status, actor) {
  await db.query("INSERT INTO operational_order_status_events(order_id,status,actor_account_id) VALUES($1,$2,$3)", [id, status, actor]);
  await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'order_status','order',$2)", [actor, id]);
}
async function priceCatalogItems(db, items) {
  const priced = [];
  for (const line of items) {
    const product = await one(db, "SELECT p.id,p.name,p.price_ore FROM operational_products p JOIN product_categories c ON c.id=p.category_id WHERE p.id=$1 AND p.available=true AND p.visible=true AND c.active=true", [line.productId]);
    if (!product) throw deny(400, "Product is unavailable");
    if (new Set(line.optionIds).size !== line.optionIds.length) throw deny(400, "Duplicate option");
    const options = [];
    for (const optionId of line.optionIds) {
      const option = await one(db, "SELECT id,name,price_ore,group_id FROM operational_product_options WHERE id=$1 AND product_id=$2 AND available=true", [optionId, product.id]);
      if (!option) throw deny(400, "Option is unavailable for this product");
      options.push(option);
    }
    const groups = (await db.query("SELECT id,kind,required FROM operational_option_groups WHERE product_id=$1", [product.id])).rows;
    for (const group of groups) {
      const selected = options.filter(option => option.group_id === group.id);
      if (group.required && !selected.length) throw deny(400, "Required option is missing");
      if (group.kind === "single" && selected.length > 1) throw deny(400, "Only one option may be selected");
    }
    priced.push({ product, options, quantity: line.quantity });
  }
  const total = priced.reduce((sum, line) => (sum + (line.product.price_ore + line.options.reduce((x, option) => x + option.price_ore, 0)) * line.quantity), 0);
  if (!Number.isSafeInteger(total) || total > 100_000_000) throw deny(400, "Order total exceeds limit");
  return { priced, total };
}

export function createPostgresApp(pool, { origins = [], kioskOrigin = "", production = false, bootstrapToken = "", googleClientId = "", mockPaymentEmails = [], prelaunchMockCheckout = false, geoapifyKey = "", reverseGeocode = fetch, messagingHub, messagingPush } = {}) {
  const app = express();
  const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 120 * 24 * 60 * 60 * 1000 };
  const setRefreshCookie = (res, token) => res.cookie(refreshCookie, token, cookieOptions);
  const clearRefreshCookie = res => res.clearCookie(refreshCookie, { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
  const readRefreshCookie = req => req.get("cookie")?.split(";").map(x => x.trim()).find(x => x.startsWith(`${refreshCookie}=`))?.slice(refreshCookie.length + 1);
  const trustedMutation = req => origins.includes(req.get("origin")) && req.is("application/json");
  const mockAllowed = req => req.operator.role === "customer" ? prelaunchMockCheckout : mockPaymentEmails.includes(req.operator.email.toLowerCase());
  const googleClient = googleClientId ? new OAuth2Client(googleClientId) : null;
  const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } }).single("image");
  const failedLogins = new Map();
  app.disable("x-powered-by");
  if (production) app.set("trust proxy", 1);
  app.use(helmet());
  app.use(express.json({ limit: "64kb" }));
  app.use("/api/v1", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.get("origin");
    if (origin && !origins.includes(origin)) return res.status(403).json({ error: "Origin not allowed" });
    if (origin) { res.set("Access-Control-Allow-Origin", origin); res.set("Vary", "Origin"); res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key"); res.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS"); }
    if (req.method === "OPTIONS") return res.sendStatus(origin ? 204 : 403);
    next();
  });
  app.use("/api/v1", rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false }));
  const route = (method, path, roles, fn) => app[method](`/api/v1${path}`, async (req, res, next) => {
    try {
      if (roles) {
        const token = req.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
        if (!token) {
          if (path.startsWith("/analytics/")) console.warn("Analytics access denied", { path, reason: "unauthenticated" });
          throw deny(401, "Authentication required");
        }
        req.operator = await one(pool, `SELECT a.id,a.email,a.role FROM operational_sessions s JOIN operational_accounts a ON a.id=s.account_id
          WHERE s.token_hash=$1 AND s.expires_at>now() AND a.active=true`, [sha(token)]);
        if (!req.operator) {
          if (path.startsWith("/analytics/")) console.warn("Analytics access denied", { path, reason: "invalid_session" });
          throw deny(401, "Authentication required");
        }
        if (!roles.includes(req.operator.role)) {
          if (path.startsWith("/analytics/")) console.warn("Analytics access denied", { path, reason: "role", role: req.operator.role });
          throw deny(403, "Forbidden");
        }
        req.tokenHash = sha(token);
      }
      await fn(req, res);
    } catch (error) { next(error); }
  });
  registerCatalogRoutes({ route, pool, transaction, trustedMutation, deny });
  registerAnalyticsRoutes({ route, pool });
  registerAccountingRoutes({ route, pool, trustedMutation, deny });
  registerReceiptRoutes({ route, pool, trustedMutation, deny, mockAllowed });
  registerKioskDeviceRoutes({ app, route, pool, transaction, deny, mockAllowed, priceCatalogItems, mockDetails });
  registerReviewRoutes({ route, pool, transaction, trustedMutation, deny, reviewSalt: bootstrapToken });
  route("post", "/menu/quote", null, async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    const input = z.object({ items: z.array(item).min(1).max(50) }).strict().parse(req.body);
    const { priced, total } = await priceCatalogItems(pool, input.items);
    res.json({ totalOre: total, currency: "SEK", lines: priced.map(line => ({ productId: line.product.id,
      name: line.product.name, quantity: line.quantity, unitPriceOre: line.product.price_ore,
      options: line.options.map(option => ({ id: option.id, name: option.name, priceOre: option.price_ore })) })) });
  });
  app.get("/api/health", async (req, res) => {
    try { await pool.query("SELECT 1"); res.json({ status: "healthy", database: "connected" }); }
    catch { res.status(503).json({ status: "unhealthy", database: "unavailable" }); }
  });
  app.use("/api/v1/auth/bootstrap", rateLimit({ windowMs: 900_000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false }));
  route("post", "/auth/bootstrap", null, async (req, res) => {
    const input = credentials.extend({ token: z.string().min(32).max(200) }).parse(req.body);
    const candidate = Buffer.from(sha(input.token));
    if (!bootstrapToken || !timingSafeEqual(candidate, Buffer.from(sha(bootstrapToken)))) throw deny(403, "Forbidden");
    const passwordHash = await bcrypt.hash(input.password, 12);
    const account = await transaction(pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(208946118)");
      if (await one(db, "SELECT 1 FROM operational_accounts LIMIT 1")) throw deny(409, "Already initialized");
      const row = await one(db, "INSERT INTO operational_accounts(email,password_hash,role) VALUES($1,$2,'manager') RETURNING id,email,role", [input.email, passwordHash]);
      await db.query("INSERT INTO employee_profiles(account_id,display_name) VALUES($1,$2)", [row.id, input.email]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action) VALUES($1,'bootstrap_manager')", [row.id]);
      return row;
    });
    res.status(201).json({ user: account });
  });
  app.use("/api/v1/auth/login", rateLimit({ windowMs: 900_000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false, message: { error: loginFailure } }));
  app.use("/api/v1/auth/register", rateLimit({ windowMs: 900_000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false }));
  app.use("/api/v1/auth/google", rateLimit({ windowMs: 900_000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false }));
  route("post", "/auth/google/challenge", null, async (req, res) => {
    if (!googleClient) throw deny(503, "Google-inloggning är inte tillgänglig just nu.");
    const nonce = randomBytes(32).toString("hex");
    await pool.query("DELETE FROM operational_google_challenges WHERE expires_at<=now()");
    await pool.query("INSERT INTO operational_google_challenges(nonce_hash,expires_at) VALUES($1,now()+interval '5 minutes')", [sha(nonce)]);
    res.json({ nonce });
  });
  route("post", "/auth/google", null, async (req, res) => {
    if (!googleClient) throw deny(503, "Google-inloggning är inte tillgänglig just nu.");
    const failure = "Google-inloggningen misslyckades. Försök igen.";
    const input = z.object({ credential: z.string().min(100).max(8192) }).strict().safeParse(req.body);
    if (!input.success) throw deny(401, failure);
    let payload;
    try { payload = (await googleClient.verifyIdToken({ idToken: input.data.credential, audience: googleClientId })).getPayload(); }
    catch { throw deny(401, failure); }
    if (!payload || !["accounts.google.com", "https://accounts.google.com"].includes(payload.iss)
      || payload.aud !== googleClientId || (payload.azp && payload.azp !== googleClientId)
      || !payload.exp || payload.exp <= Date.now() / 1000 || !payload.sub || !payload.email_verified
      || !payload.email || !payload.nonce || !/^[a-f0-9]{64}$/.test(payload.nonce)) throw deny(401, failure);
    const email = z.email().max(160).safeParse(payload.email.toLowerCase());
    if (!email.success) throw deny(401, failure);
    const result = await transaction(pool, async db => {
      const challenge = await one(db, "DELETE FROM operational_google_challenges WHERE nonce_hash=$1 AND expires_at>now() RETURNING nonce_hash", [sha(payload.nonce)]);
      if (!challenge) throw deny(401, failure);
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [payload.sub]);
      let account = await one(db, "SELECT id,email,role,active FROM operational_accounts WHERE google_subject=$1", [payload.sub]);
      if (!account) {
        if (await one(db, "SELECT 1 FROM operational_accounts WHERE email=$1", [email.data])) throw deny(409, "Ett konto med denna e-postadress finns redan. Logga in med din tidigare metod.");
        const unusablePasswordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 12);
        account = await one(db, "INSERT INTO operational_accounts(email,password_hash,role,google_subject) VALUES($1,$2,'customer',$3) RETURNING id,email,role,active", [email.data, unusablePasswordHash, payload.sub]);
        await db.query("INSERT INTO customer_profiles(account_id,display_name) VALUES($1,$2)", [account.id, String(payload.name || email.data.split("@")[0]).slice(0, 100)]);
        await db.query("INSERT INTO operational_audit(actor_account_id,action) VALUES($1,'register_google_customer')", [account.id]);
      }
      if (!account.active || account.role !== "customer") throw deny(403, failure);
      if (typeof payload.picture === "string" && /^https:\/\/lh[0-9]+\.googleusercontent\.com\//.test(payload.picture)) {
        await db.query("UPDATE customer_profiles SET google_picture_url=$2 WHERE account_id=$1", [account.id, payload.picture.slice(0, 500)]);
      }
      const token = randomBytes(32).toString("hex");
      const refresh = randomBytes(32).toString("hex");
      await db.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at,refresh_hash,refresh_expires_at) VALUES($1,$2,now()+interval '15 minutes',$3,now()+interval '120 days')", [sha(token), account.id, sha(refresh)]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action) VALUES($1,'login_google')", [account.id]);
      return { account, token, refresh };
    });
    setRefreshCookie(res, result.refresh);
    res.json({ token: result.token, expiresInSeconds: customerAccessSeconds, user: { id: result.account.id, email: result.account.email, role: result.account.role } });
  });
  route("post", "/auth/register", null, async (req, res) => {
    const input = registration.parse(req.body);
    const passwordHash = await bcrypt.hash(input.password, 12);
    const result = await transaction(pool, async db => {
      const account = await one(db, "INSERT INTO operational_accounts(email,password_hash,role) VALUES($1,$2,'customer') RETURNING id,email,role", [input.email, passwordHash]);
      await db.query("INSERT INTO customer_profiles(account_id,display_name) VALUES($1,$2)", [account.id, input.displayName]);
      const token = randomBytes(32).toString("hex");
      const refresh = randomBytes(32).toString("hex");
      await db.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at,refresh_hash,refresh_expires_at) VALUES($1,$2,now()+interval '15 minutes',$3,now()+interval '120 days')", [sha(token), account.id, sha(refresh)]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action) VALUES($1,'register_customer')", [account.id]);
      return { account, token, refresh };
    });
    setRefreshCookie(res, result.refresh);
    res.status(201).json({ token: result.token, expiresInSeconds: customerAccessSeconds, user: result.account });
  });
  route("post", "/auth/login", null, async (req, res) => {
    const started = Date.now();
    const parsed = credentials.safeParse(req.body);
    if (!parsed.success) {
      await bcrypt.compare(String(req.body?.password ?? ""), dummyHash);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, 300 - (Date.now() - started))));
      throw deny(401, loginFailure);
    }
    const input = parsed.data;
    const accountKey = sha(input.email);
    const accountThrottle = await one(pool, "SELECT failures FROM operational_login_throttle WHERE account_key=$1 AND expires_at>now()", [accountKey]);
    if (accountThrottle?.failures >= 20) throw deny(429, loginFailure);
    const attemptKey = sha(`${req.ip}:${input.email}`);
    const prior = failedLogins.get(attemptKey);
    const failures = prior && prior.until > Date.now() ? prior.count : 0;
    const account = await one(pool, "SELECT id,email,password_hash,role FROM operational_accounts WHERE email=$1 AND active=true", [input.email]);
    const valid = await bcrypt.compare(input.password, account?.password_hash ?? dummyHash);
    if (!account || !valid) {
      await pool.query(`INSERT INTO operational_login_throttle(account_key,failures,expires_at) VALUES($1,1,now()+interval '15 minutes')
        ON CONFLICT(account_key) DO UPDATE SET failures=CASE WHEN operational_login_throttle.expires_at>now() THEN operational_login_throttle.failures+1 ELSE 1 END,
        expires_at=now()+interval '15 minutes'`, [accountKey]);
      failedLogins.set(attemptKey, { count: failures + 1, until: Date.now() + 900_000 });
      if (failedLogins.size > 5000) for (const [key, value] of failedLogins) if (value.until < Date.now()) failedLogins.delete(key);
      await pool.query("INSERT INTO operational_audit(action) VALUES('login_failed')");
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(3000, 300 * 2 ** Math.min(failures, 4)) - (Date.now() - started))));
      throw deny(401, loginFailure);
    }
    failedLogins.delete(attemptKey);
    const token = randomBytes(32).toString("hex");
    const refresh = account.role === "customer" ? randomBytes(32).toString("hex") : null;
    await transaction(pool, async db => {
      await db.query("DELETE FROM operational_login_throttle WHERE expires_at<=now()");
      await db.query("DELETE FROM operational_login_throttle WHERE account_key=$1", [accountKey]);
      await db.query("DELETE FROM operational_sessions WHERE COALESCE(refresh_expires_at,expires_at)<=now()");
      await db.query("INSERT INTO operational_sessions(token_hash,account_id,expires_at,refresh_hash,refresh_expires_at) VALUES($1,$2,now()+($3::integer * interval '1 second'),$4,CASE WHEN $4::text IS NULL THEN NULL ELSE now()+interval '120 days' END)", [sha(token), account.id, refresh ? customerAccessSeconds : 28800, refresh ? sha(refresh) : null]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action) VALUES($1,'login')", [account.id]);
    });
    if (refresh) setRefreshCookie(res, refresh);
    res.json({ token, expiresInSeconds: refresh ? customerAccessSeconds : 28800, user: { id: account.id, email: account.email, role: account.role } });
  });
  app.use("/api/v1/auth/refresh", rateLimit({ windowMs: 900_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false }));
  route("post", "/auth/refresh", null, async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Trusted origin and JSON content type required");
    if (req.body && (typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length)) throw deny(400, "Invalid request");
    const refresh = readRefreshCookie(req);
    const legacyToken = !refresh ? req.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] : null;
    if ((!refresh || !/^[a-f0-9]{64}$/.test(refresh)) && !legacyToken) throw deny(401, "Refresh required");
    const result = await transaction(pool, async db => {
      if (legacyToken) {
        const session = await one(db, `SELECT s.id,s.account_id,a.email,a.role FROM operational_sessions s JOIN operational_accounts a ON a.id=s.account_id
          WHERE s.token_hash=$1 AND s.expires_at>now() AND s.refresh_hash IS NULL AND a.role='customer' AND a.active=true FOR UPDATE OF s`, [sha(legacyToken)]);
        if (!session) return "invalid";
        const token = randomBytes(32).toString("hex");
        const nextRefresh = randomBytes(32).toString("hex");
        await db.query(`UPDATE operational_sessions SET token_hash=$2,expires_at=now()+interval '15 minutes',
          refresh_hash=$3,refresh_expires_at=now()+interval '120 days' WHERE id=$1`, [session.id, sha(token), sha(nextRefresh)]);
        return { token, refresh: nextRefresh, user: { id: session.account_id, email: session.email, role: session.role } };
      }
      const session = await one(db, `SELECT s.id,s.account_id,s.refresh_hash,s.previous_refresh_hash,s.previous_refresh_at,s.refresh_expires_at,a.email,a.role,a.active
        FROM operational_sessions s JOIN operational_accounts a ON a.id=s.account_id
        WHERE (s.refresh_hash=$1 OR s.previous_refresh_hash=$1) AND a.role='customer' FOR UPDATE OF s`, [sha(refresh)]);
      if (!session) return "invalid";
      if (session.previous_refresh_hash === sha(refresh)) {
        if (Date.now() - new Date(session.previous_refresh_at).getTime() <= 10_000) return "stale";
        await db.query("DELETE FROM operational_sessions WHERE id=$1", [session.id]);
        return "replay";
      }
      if (!session.active || new Date(session.refresh_expires_at) <= new Date()) return "invalid";
      const token = randomBytes(32).toString("hex");
      const nextRefresh = randomBytes(32).toString("hex");
      await db.query(`UPDATE operational_sessions SET token_hash=$2,expires_at=now()+interval '15 minutes',
        previous_refresh_hash=refresh_hash,previous_refresh_at=now(),refresh_hash=$3,refresh_expires_at=now()+interval '120 days' WHERE id=$1`,
        [session.id, sha(token), sha(nextRefresh)]);
      return { token, refresh: nextRefresh, user: { id: session.account_id, email: session.email, role: session.role } };
    });
    if (result === "stale") throw deny(409, "Refresh already rotated; retry with the latest cookie");
    if (result === "replay" || result === "invalid") { clearRefreshCookie(res); throw deny(401, "Refresh required"); }
    setRefreshCookie(res, result.refresh);
    res.json({ token: result.token, expiresInSeconds: customerAccessSeconds, user: result.user });
  });
  route("get", "/auth/me", ["customer", "staff", "driver", "manager"], async (req, res) => res.json({ user: req.operator }));
  route("get", "/my/profile", ["customer"], async (req, res) => {
    const profile = await one(pool, "SELECT a.email,c.display_name,c.phone,(c.avatar_image IS NOT NULL) AS has_avatar,c.google_picture_url FROM customer_profiles c JOIN operational_accounts a ON a.id=c.account_id WHERE a.id=$1", [req.operator.id]);
    res.json({ profile: required(profile, "Profile not found") });
  });
  route("get", "/my/delivery-address", ["customer"], async (req, res) => {
    const row = await one(pool, "SELECT street,postal_code AS \"postalCode\",city,apartment,floor,location_type AS \"locationType\",handoff FROM customer_delivery_addresses WHERE account_id=$1", [req.operator.id]);
    res.json({ address: row ?? null });
  });
  route("put", "/my/delivery-address", ["customer"], async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    const input = savedDeliveryAddress.parse(req.body);
    const row = await one(pool, `INSERT INTO customer_delivery_addresses(account_id,street,postal_code,city,apartment,floor,location_type,handoff)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(account_id) DO UPDATE SET street=excluded.street,postal_code=excluded.postal_code,
      city=excluded.city,apartment=excluded.apartment,floor=excluded.floor,location_type=excluded.location_type,handoff=excluded.handoff,updated_at=now()
      RETURNING street,postal_code AS "postalCode",city,apartment,floor,location_type AS "locationType",handoff`,
      [req.operator.id, input.street, input.postalCode, input.city, input.apartment, input.floor, input.locationType, input.handoff]);
    res.json({ address: row });
  });
  route("delete", "/my/delivery-address", ["customer"], async (req, res) => {
    if (!origins.includes(req.get("origin"))) throw deny(403, "Forbidden");
    await pool.query("DELETE FROM customer_delivery_addresses WHERE account_id=$1", [req.operator.id]);
    res.sendStatus(204);
  });
  app.use("/api/v1/my/reverse-geocode", rateLimit({ windowMs: 60_000, limit: 6, standardHeaders: "draft-8", legacyHeaders: false }));
  route("get", "/my/reverse-geocode/config", ["customer"], async (req, res) => res.json({ enabled: Boolean(geoapifyKey) }));
  route("post", "/my/reverse-geocode", ["customer"], async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    const coordinates = coordinatesInput.parse(req.body);
    if (!geoapifyKey) throw deny(503, "Address lookup unavailable");
    const url = new URL("https://api.geoapify.com/v1/geocode/reverse");
    url.search = new URLSearchParams({ lat: String(coordinates.latitude), lon: String(coordinates.longitude), format: "json", lang: "sv", apiKey: geoapifyKey }).toString();
    const response = await reverseGeocode(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw deny(502, "Address lookup unavailable");
    const properties = (await response.json())?.results?.[0];
    const city = properties?.city || properties?.town || properties?.village || properties?.municipality;
    if (properties?.country_code?.toLowerCase() !== "se" || !properties.street || !properties.housenumber || !properties.postcode || !city) throw deny(404, "Address not found");
    const address = savedDeliveryAddress.safeParse({ street: `${properties.street} ${properties.housenumber}`, postalCode: properties.postcode,
      city, apartment: "", floor: "", locationType: "apartment", handoff: "customer" });
    if (!address.success) throw deny(404, "Address not found");
    res.json({ street: address.data.street, postalCode: address.data.postalCode, city: address.data.city });
  });
  route("get", "/my/cart", ["customer"], async (req, res) => {
    const row = await one(pool, "SELECT lines,version FROM customer_carts WHERE account_id=$1", [req.operator.id]);
    res.json(row ?? { lines: [], version: 0 });
  });
  route("get", "/my/mock-payments/access", ["customer"], async (req, res) => {
    res.json({ enabled: mockAllowed(req) });
  });
  route("get", "/my/mock-orders", ["customer"], async (req, res) => {
    if (!mockAllowed(req)) throw deny(403, "Forbidden");
    const orders = (await pool.query("SELECT id,reference,order_number,order_source,payment_method,mock_payment_status,fulfilment,lines,total_ore,delivery,status,created_at,accepted_at,preparation_minutes,preparation_ends_at,ready_at,picked_at,en_route_at,delivered_at FROM customer_mock_orders WHERE account_id=$1 ORDER BY created_at DESC LIMIT 100", [req.operator.id])).rows;
    res.json({ orders: orders.map(order => ({ ...order, demoOnly: true })) });
  });
  route("get", "/my/mock-order-events", ["customer"], async (req, res) => {
    if (!mockAllowed(req)) throw deny(403, "Forbidden");
    const events = (await pool.query(`SELECT e.id,e.status,e.created_at,m.reference,m.order_number,m.fulfilment
      FROM customer_mock_order_events e JOIN customer_mock_orders m ON m.id=e.order_id
      WHERE m.account_id=$1 AND e.status<>'new' ORDER BY e.created_at DESC LIMIT 100`, [req.operator.id])).rows;
    res.json({ events });
  });
  route("post", "/my/mock-payments", ["customer"], async (req, res) => {
    if (!mockAllowed(req)) throw deny(403, "Forbidden");
    if (!trustedMutation(req)) throw deny(403, "Trusted origin and JSON content type required");
    const input = mockPaymentInput.parse(req.body);
    const total = input.lines.reduce((sum, line) => sum + line.quantity * line.unitPriceOre, 0);
    if (!Number.isSafeInteger(total) || total < 1 || total > 10_000_000) throw deny(400, "Invalid demo total");
    const id = randomUUID();
    const reference = `DEMO-${randomBytes(6).toString("hex").toUpperCase()}`;
    const result = await transaction(pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`mock:${req.operator.id}:${input.requestId}`]);
      const previous = await one(db, "SELECT id FROM customer_mock_orders WHERE account_id=$1 AND request_id=$2", [req.operator.id, input.requestId]);
      if (previous) return { created: false, order: await mockDetails(db, previous.id) };
      const created = await one(db, `INSERT INTO customer_mock_orders(id,account_id,request_id,reference,payment_method,fulfilment,lines,total_ore,delivery)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb) RETURNING id`,
        [id, req.operator.id, input.requestId, reference, input.method, input.fulfilment, JSON.stringify(input.lines), total, input.delivery ? JSON.stringify(input.delivery) : null]);
      await db.query("INSERT INTO customer_mock_order_events(order_id,actor_account_id,status) VALUES($1,$2,'new')", [created.id, req.operator.id]);
      return { created: true, order: await mockDetails(db, created.id) };
    });
    const order = result.order;
    res.status(result.created ? 201 : 200).json({ order: { ...order, demoOnly: true, paymentStatus: `mock_${order.mock_payment_status}` } });
  });
  route("post", "/kiosk/test-orders", ["staff", "manager"], async (req, res) => {
    if (!mockAllowed(req)) throw deny(403, "Test mode is not available for this operator");
    if (!kioskOrigin || req.get("origin") !== kioskOrigin || !trustedMutation(req)) throw deny(403, "Kiosk origin required");
    const input = kioskTestOrderInput.parse(req.body);
    const fingerprint = sha(JSON.stringify(input));
    const result = await transaction(pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`kiosk:${req.operator.id}:${input.requestId}`]);
      const previous = await one(db, "SELECT id,request_fingerprint FROM customer_mock_orders WHERE account_id=$1 AND request_id=$2", [req.operator.id, input.requestId]);
      if (previous) {
        if (previous.request_fingerprint !== fingerprint) throw deny(409, "Request ID belongs to another order");
        return { created: false, order: await mockDetails(db, previous.id) };
      }
      const { priced, total } = await priceCatalogItems(db, input.items);
      if (total < 1 || total > 10_000_000) throw deny(400, "Invalid test total");
      const lines = priced.map(line => ({ productKey: line.product.id, name: line.product.name, quantity: line.quantity,
        unitPriceOre: Number(line.product.price_ore) + line.options.reduce((sum, option) => sum + Number(option.price_ore), 0),
        options: line.options.map(option => option.name), selections: {} }));
      const id = randomUUID();
      const reference = `KTEST-${randomBytes(6).toString("hex").toUpperCase()}`;
      await db.query(`INSERT INTO customer_mock_orders(id,account_id,request_id,request_fingerprint,reference,payment_method,fulfilment,lines,total_ore,order_source)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'kassasystem')`, [id, req.operator.id, input.requestId, fingerprint, reference,
        input.method, input.fulfilment, JSON.stringify(lines), total]);
      await db.query("INSERT INTO customer_mock_order_events(order_id,actor_account_id,status) VALUES($1,$2,'new')", [id, req.operator.id]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'kiosk_test_order','mock_order',$2)", [req.operator.id, id]);
      return { created: true, order: await mockDetails(db, id) };
    });
    res.status(result.created ? 201 : 200).json({ order: { ...result.order, demoOnly: true, paymentStatus: "mock_succeeded" } });
  });
  route("get", "/test/orders", ["staff", "manager"], async (req, res) => {
    if (!mockAllowed(req)) throw deny(403, "Forbidden");
    const orders = (await pool.query(`SELECT m.id,m.reference,m.order_number,m.order_source,m.payment_method,m.mock_payment_status,m.fulfilment,m.lines,m.total_ore,m.delivery,m.status,m.created_at,
      m.accepted_at,m.preparation_minutes,m.preparation_ends_at,m.ready_at,
      CASE WHEN m.order_source='kassasystem' THEN 'Kassasystem' ELSE c.display_name END AS customer_name,
      CASE WHEN m.order_source='kassasystem' THEN NULL ELSE a.email END AS customer_email
      FROM customer_mock_orders m JOIN operational_accounts a ON a.id=m.account_id LEFT JOIN customer_profiles c ON c.account_id=a.id
      ORDER BY m.created_at DESC LIMIT 100`)).rows;
    res.json({ orders: orders.map(order => ({ ...order, demoOnly: true, paymentStatus: `mock_${order.mock_payment_status}` })) });
  });
  async function mockTransition(req, expected, target, minutes) {
    if (!mockAllowed(req) || !trustedMutation(req)) throw deny(403, "Forbidden");
    return transaction(pool, async db => {
      const id = uuid.parse(req.params.id);
      const order = required(await one(db, "SELECT id,status FROM customer_mock_orders WHERE id=$1 FOR UPDATE", [id]));
      if (order.status !== expected) throw deny(409, "Invalid test order transition");
      if (target === "preparing") await db.query("UPDATE customer_mock_orders SET status='preparing',accepted_at=now(),preparation_minutes=$2,preparation_ends_at=now()+($2::integer * interval '1 minute') WHERE id=$1", [id, minutes]);
      else {
        const fulfilment = await one(db, "SELECT fulfilment FROM customer_mock_orders WHERE id=$1", [id]);
        const driver = fulfilment.fulfilment === "delivery" ? await one(db, "SELECT id FROM operational_accounts WHERE role='driver' AND active=true AND email=ANY($1::text[]) ORDER BY id LIMIT 1", [mockPaymentEmails]) : null;
        if (fulfilment.fulfilment === "delivery" && !driver) throw deny(503, "No test driver available");
        await db.query("UPDATE customer_mock_orders SET status='ready',ready_at=now(),assigned_driver_account_id=$2 WHERE id=$1", [id, driver?.id ?? null]);
      }
      await db.query("INSERT INTO customer_mock_order_events(order_id,actor_account_id,status) VALUES($1,$2,$3)", [id, req.operator.id, target]);
      return { ...await mockDetails(db, id), demoOnly: true, paymentStatus: "mock_succeeded" };
    });
  }
  route("post", "/test/orders/:id/accept", ["staff", "manager"], async (req, res) => {
    const minutes = z.object({ minutes: z.number().int().min(1).max(1440) }).strict().parse(req.body).minutes;
    res.json(await mockTransition(req, "new", "preparing", minutes));
  });
  route("post", "/test/orders/:id/ready", ["staff", "manager"], async (req, res) => {
    z.object({}).strict().parse(req.body);
    res.json(await mockTransition(req, "preparing", "ready"));
  });
  route("get", "/test/deliveries", ["driver"], async (req, res) => {
    if (!mockAllowed(req)) throw deny(403, "Forbidden");
    const deliveries = (await pool.query(`SELECT m.id,m.reference,m.order_number,m.order_source,m.delivery,m.ready_at,m.picked_at,m.en_route_at,m.delivered_at,m.created_at,m.status,c.display_name AS customer_name
      FROM customer_mock_orders m JOIN operational_accounts a ON a.id=m.account_id LEFT JOIN customer_profiles c ON c.account_id=a.id
      WHERE m.assigned_driver_account_id=$1 AND m.fulfilment='delivery' AND m.status IN ('ready','picked','en_route','delivered') ORDER BY m.ready_at DESC LIMIT 100`, [req.operator.id])).rows;
    res.json({ deliveries: deliveries.map(delivery => ({ ...delivery, demoOnly: true })) });
  });
  route("post", "/test/deliveries/:id/status", ["driver"], async (req, res) => {
    if (!mockAllowed(req) || !trustedMutation(req)) throw deny(403, "Forbidden");
    const target = z.object({ status: z.enum(["picked", "en_route", "delivered"]) }).strict().parse(req.body).status;
    const expected = { picked: "ready", en_route: "picked", delivered: "en_route" }[target];
    const column = { picked: "picked_at", en_route: "en_route_at", delivered: "delivered_at" }[target];
    const order = await transaction(pool, async db => {
      const id = uuid.parse(req.params.id);
      const current = required(await one(db, "SELECT status FROM customer_mock_orders WHERE id=$1 AND assigned_driver_account_id=$2 AND fulfilment='delivery' FOR UPDATE", [id, req.operator.id]));
      if (current.status !== expected) throw deny(409, "Invalid test delivery transition");
      await db.query(`UPDATE customer_mock_orders SET status=$2,${column}=now() WHERE id=$1`, [id, target]);
      await db.query("INSERT INTO customer_mock_order_events(order_id,actor_account_id,status) VALUES($1,$2,$3)", [id, req.operator.id, target]);
      return mockDetails(db, id);
    });
    res.json({ order: { ...order, demoOnly: true, paymentStatus: "mock_succeeded" } });
  });
  route("post", "/my/cart/mutations", ["customer"], async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Trusted origin and JSON content type required");
    const input = cartMutation.parse(req.body);
    const result = await transaction(pool, async db => {
      await db.query("INSERT INTO customer_carts(account_id) VALUES($1) ON CONFLICT DO NOTHING", [req.operator.id]);
      const current = await one(db, "SELECT lines,version FROM customer_carts WHERE account_id=$1 FOR UPDATE", [req.operator.id]);
      const duplicate = await one(db, "SELECT 1 FROM customer_cart_mutations WHERE account_id=$1 AND request_id=$2", [req.operator.id, input.requestId]);
      if (duplicate) return current;
      let lines = z.array(cartLine).max(100).parse(current.lines);
      const index = "key" in input ? lines.findIndex(line => cartKey(line) === input.key) : -1;
      if (input.type === "add") {
        const existing = lines.findIndex(line => cartKey(line) === cartKey(input.line));
        if (existing >= 0) {
          const quantity = lines[existing].quantity + input.line.quantity;
          if (quantity > 20) throw deny(409, "Cart quantity exceeds limit");
          lines[existing] = { ...lines[existing], quantity };
        } else lines = [...lines, input.line];
      } else if (input.type === "replace") {
        if (index < 0) throw deny(409, "Cart changed on another device");
        lines = lines.filter((_, position) => position !== index);
        const existing = lines.findIndex(line => cartKey(line) === cartKey(input.line));
        if (existing >= 0) {
          const quantity = lines[existing].quantity + input.line.quantity;
          if (quantity > 20) throw deny(409, "Cart quantity exceeds limit");
          lines[existing] = { ...lines[existing], quantity };
        } else lines.push(input.line);
      } else if (input.type === "setQuantity") {
        if (index < 0) throw deny(409, "Cart changed on another device");
        lines[index] = { ...lines[index], quantity: input.quantity };
      } else if (input.type === "remove") {
        lines = lines.filter(line => cartKey(line) !== input.key);
      } else lines = [];
      if (lines.length > 100) throw deny(409, "Cart line limit reached");
      const updated = await one(db, "UPDATE customer_carts SET lines=$2::jsonb,version=version+1,updated_at=now() WHERE account_id=$1 RETURNING lines,version", [req.operator.id, JSON.stringify(lines)]);
      await db.query("INSERT INTO customer_cart_mutations(account_id,request_id) VALUES($1,$2)", [req.operator.id, input.requestId]);
      return updated;
    });
    res.json(result);
  });
  route("post", "/my/profile", ["customer"], async (req, res) => {
    const input = z.object({ displayName: z.string().trim().min(1).max(100), phone: z.union([z.string().trim().regex(/^[+0-9 ()-]{6,30}$/), z.literal("")]) }).strict().parse(req.body);
    const profile = await transaction(pool, async db => {
      const updated = await one(db, `UPDATE customer_profiles SET display_name=$2,phone=$3 WHERE account_id=$1
        RETURNING display_name,phone`, [req.operator.id, input.displayName, input.phone || null]);
      if (!updated) throw deny(404, "Profile not found");
      await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'update_profile','customer',$2)", [req.operator.id, String(req.operator.id)]);
      return updated;
    });
    res.json({ profile: { email: req.operator.email, ...profile } });
  });
  route("get", "/my/profile/avatar", ["customer"], async (req, res) => {
    const row = await one(pool, "SELECT avatar_image FROM customer_profiles WHERE account_id=$1", [req.operator.id]);
    if (!row?.avatar_image) throw deny(404, "Image not found");
    res.type("image/webp").send(row.avatar_image);
  });
  app.use("/api/v1/my/profile/avatar", rateLimit({ windowMs: 900_000, limit: 12, standardHeaders: "draft-8", legacyHeaders: false }));
  route("post", "/my/profile/avatar", ["customer"], async (req, res) => {
    await new Promise((resolve, reject) => avatarUpload(req, res, error => error ? reject(error) : resolve()));
    if (!req.file || !["image/jpeg", "image/png", "image/webp"].includes(req.file.mimetype)) throw deny(400, "Invalid image");
    let image;
    try { image = await sharp(req.file.buffer, { limitInputPixels: 16_000_000 }).rotate().resize(256, 256, { fit: "cover" }).webp({ quality: 82 }).toBuffer(); }
    catch { throw deny(400, "Invalid image"); }
    await pool.query("UPDATE customer_profiles SET avatar_image=$2 WHERE account_id=$1", [req.operator.id, image]);
    res.status(201).json({ has_avatar: true });
  });
  route("post", "/my/profile/avatar/remove", ["customer"], async (req, res) => {
    await pool.query("UPDATE customer_profiles SET avatar_image=NULL WHERE account_id=$1", [req.operator.id]);
    res.json({ has_avatar: false });
  });
  app.use("/api/v1/my/complaints", rateLimit({ windowMs: 900_000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false }));
  route("post", "/my/complaints", ["customer"], async (req, res) => {
    const input = z.object({ category: z.enum(["order", "food", "delivery", "other", "complaint", "suggestion", "praise"]), orderNumber: z.number().int().positive().optional(), details: z.string().trim().min(10).max(2000) }).strict().parse(req.body);
    const complaint = await transaction(pool, async db => {
      const order = input.orderNumber ? await one(db, `SELECT o.id FROM operational_orders o JOIN customer_profiles c ON c.id=o.customer_id
        WHERE o.order_number=$1 AND c.account_id=$2`, [input.orderNumber, req.operator.id]) : null;
      if (input.orderNumber && !order) throw deny(400, "Order number is not available");
      return one(db, `INSERT INTO customer_complaints(id,account_id,order_id,category,details)
        VALUES($1,$2,$3,$4,$5) RETURNING id,created_at`, [randomUUID(), req.operator.id, order?.id ?? null, input.category, input.details]);
    });
    res.status(201).json({ complaint });
  });
  route("post", "/auth/logout", ["customer", "staff", "driver", "manager"], async (req, res) => {
    if (req.operator.role === "customer" && !trustedMutation(req)) throw deny(403, "Trusted origin and JSON content type required");
    await pool.query("DELETE FROM operational_sessions WHERE token_hash=$1", [req.tokenHash]);
    if (req.operator.role === "customer") clearRefreshCookie(res);
    res.json({ success: true });
  });
  route("post", "/accounts", ["manager"], async (req, res) => {
    const input = credentials.extend({ role: z.enum(["customer", "staff", "driver"]), displayName: z.string().trim().min(1).max(100) }).parse(req.body);
    const passwordHash = await bcrypt.hash(input.password, 12);
    const account = await transaction(pool, async db => {
      const row = await one(db, "INSERT INTO operational_accounts(email,password_hash,role) VALUES($1,$2,$3) RETURNING id,email,role", [input.email, passwordHash, input.role]);
      await db.query(`INSERT INTO ${input.role === "customer" ? "customer_profiles" : "employee_profiles"}(account_id,display_name) VALUES($1,$2)`, [row.id, input.displayName]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'create_account','account',$2)", [req.operator.id, String(row.id)]);
      return row;
    });
    res.status(201).json({ user: account });
  });
  app.use("/api/v1/accounts/:id/password", rateLimit({ windowMs: 900_000, limit: 6, standardHeaders: "draft-8", legacyHeaders: false }));
  app.use("/api/v1/accounts/rotate-test-customer", rateLimit({ windowMs: 900_000, limit: 6, standardHeaders: "draft-8", legacyHeaders: false }));
  route("post", "/accounts/rotate-test-customer", ["manager"], async (req, res) => {
    const input = z.object({ currentPassword: z.string().min(1), password: z.string().min(20).max(128) }).strict().parse(req.body);
    await transaction(pool, async db => {
      const manager = await one(db, "SELECT password_hash FROM operational_accounts WHERE id=$1 AND role='manager' AND active=true FOR UPDATE", [req.operator.id]);
      if (!manager || !(await bcrypt.compare(input.currentPassword, manager.password_hash))) throw deny(403, "Forbidden");
      const account = await one(db, "SELECT id FROM operational_accounts WHERE email=$1 AND role='customer' AND active=true FOR UPDATE", ["test.customer@alibaba.invalid"]);
      if (!account) throw deny(404, "Account not found");
      await db.query("UPDATE operational_accounts SET password_hash=$1 WHERE id=$2", [await bcrypt.hash(input.password, 12), account.id]);
      await db.query("DELETE FROM operational_sessions WHERE account_id=$1", [account.id]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'rotate_password','account',$2)", [req.operator.id, String(account.id)]);
    });
    res.json({ success: true });
  });
  route("post", "/accounts/:id/password", ["manager"], async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const input = z.object({ currentPassword: z.string().min(1), password: z.string().min(20).max(128) }).strict().parse(req.body);
    const passwordHash = await bcrypt.hash(input.password, 12);
    await transaction(pool, async db => {
      const manager = await one(db, "SELECT password_hash FROM operational_accounts WHERE id=$1 AND role='manager' AND active=true FOR UPDATE", [req.operator.id]);
      if (!manager || !(await bcrypt.compare(input.currentPassword, manager.password_hash))) throw deny(403, "Forbidden");
      const account = await one(db, "SELECT id FROM operational_accounts WHERE id=$1 AND active=true FOR UPDATE", [id]);
      if (!account) throw deny(404, "Account not found");
      await db.query("UPDATE operational_accounts SET password_hash=$1 WHERE id=$2", [passwordHash, id]);
      await db.query("DELETE FROM operational_sessions WHERE account_id=$1", [id]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'rotate_password','account',$2)", [req.operator.id, String(id)]);
    });
    res.json({ success: true });
  });
  route("get", "/catalog", ["customer", "staff", "manager"], async (req, res) => {
    const products = (await pool.query(`SELECT p.id,p.category_id,p.name,p.price_ore,p.currency,p.available,p.visible,p.description,p.image_url,p.sort_order,
      COALESCE(json_agg(json_build_object('id',x.id,'name',x.name,'price_ore',x.price_ore) ORDER BY x.name) FILTER (WHERE x.id IS NOT NULL),'[]'::json) AS options
      FROM operational_products p JOIN product_categories c ON c.id=p.category_id
      LEFT JOIN operational_product_options x ON x.product_id=p.id AND (x.available OR $1=false)
      WHERE ((p.available AND p.visible AND c.active) OR $1=false) GROUP BY p.id,c.sort_order ORDER BY c.sort_order,p.sort_order,p.id`, [req.operator.role === "customer"])).rows;
    res.json({ products });
  });
  route("post", "/orders", ["customer", "staff", "manager"], async (req, res) => {
    const key = req.get("idempotency-key");
    if (!key || !/^[\w-]{16,100}$/.test(key)) throw deny(400, "A valid Idempotency-Key is required");
    const input = orderInput.parse(req.body);
    const fingerprint = sha(JSON.stringify(input));
    const result = await transaction(pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${req.operator.id}:${key}`]);
      const previous = await one(db, "SELECT fingerprint,order_id FROM operational_order_requests WHERE account_id=$1 AND request_key=$2", [req.operator.id, key]);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw deny(409, "Idempotency key already used for a different order");
        return { order: await details(db, previous.order_id), existing: true };
      }
      let customerId = null;
      if (req.operator.role === "customer") {
        customerId = (await one(db, "SELECT id FROM customer_profiles WHERE account_id=$1", [req.operator.id]))?.id;
        if (!customerId) throw deny(409, "Customer profile is required");
      } else if (input.customerName) {
        customerId = (await one(db, "INSERT INTO customer_profiles(display_name) VALUES($1) RETURNING id", [input.customerName])).id;
      }
      const { priced, total } = await priceCatalogItems(db, input.items);
      const id = randomUUID();
      await db.query("INSERT INTO operational_orders(id,customer_id,status,fulfilment,total_ore,order_source) VALUES($1,$2,'new',$3,$4,$5)", [id, customerId, input.fulfilment, total, req.operator.role === "customer" ? "restaurant" : "kassasystem"]);
      for (const line of priced) {
        const row = await one(db, "INSERT INTO operational_order_items(order_id,product_id,product_name,quantity,unit_price_ore) VALUES($1,$2,$3,$4,$5) RETURNING id", [id, line.product.id, line.product.name, line.quantity, line.product.price_ore]);
        for (const option of line.options) await db.query("INSERT INTO operational_order_item_options(item_id,option_id,option_name,unit_price_ore) VALUES($1,$2,$3,$4)", [row.id, option.id, option.name, option.price_ore]);
      }
      if (input.delivery) await db.query("INSERT INTO operational_deliveries(id,order_id,status,address,contact_phone,instructions) VALUES($1,$2,'ready',$3,$4,$5)", [randomUUID(), id, input.delivery.address, input.delivery.contactPhone, input.delivery.instructions]);
      await db.query("INSERT INTO operational_payments(id,order_id,status,amount_ore) VALUES($1,$2,'pending',$3)", [randomUUID(), id, total]);
      await db.query("INSERT INTO operational_order_requests(account_id,request_key,fingerprint,order_id) VALUES($1,$2,$3,$4)", [req.operator.id, key, fingerprint, id]);
      await event(db, id, "new", req.operator.id);
      return { order: await details(db, id), existing: false };
    });
    res.status(result.existing ? 200 : 201).json(result.order);
  });
  route("get", "/orders", ["staff", "manager"], async (req, res) => res.json({ orders: (await pool.query("SELECT id,order_number,order_source,status,fulfilment,total_ore,currency,created_at,preparation_minutes,preparation_ends_at FROM operational_orders ORDER BY created_at DESC,order_number DESC LIMIT 100")).rows }));
  route("get", "/my/orders", ["customer"], async (req, res) => res.json({ orders: (await pool.query("SELECT o.id,o.order_number,o.order_source,o.status,o.fulfilment,o.total_ore,o.currency,o.created_at FROM operational_orders o JOIN customer_profiles c ON c.id=o.customer_id WHERE c.account_id=$1 ORDER BY o.created_at DESC,o.order_number DESC LIMIT 100", [req.operator.id])).rows }));
  route("get", "/orders/:id", ["customer", "staff", "manager"], async (req, res) => {
    const id = uuid.parse(req.params.id);
    const order = await details(pool, id);
    if (req.operator.role === "customer" && !(await one(pool, "SELECT 1 FROM customer_profiles WHERE id=$1 AND account_id=$2", [order.customer_id, req.operator.id]))) throw deny(403, "Forbidden");
    res.json(order);
  });
  async function change(req, expected, target, extra = {}) {
    return transaction(pool, async db => {
      const id = uuid.parse(req.params.id);
      const order = required(await one(db, "SELECT * FROM operational_orders WHERE id=$1 FOR UPDATE", [id]));
      if (req.operator.role === "customer") {
        if (target !== "cancelled" || !(await one(db, "SELECT 1 FROM customer_profiles WHERE id=$1 AND account_id=$2", [order.customer_id, req.operator.id]))) throw deny(403, "Forbidden");
      }
      if (order.status !== expected) throw deny(409, "Invalid order transition");
      if (target === "completed" && order.fulfilment === "delivery") throw deny(409, "Delivery must be completed by its driver");
      await db.query(`UPDATE operational_orders SET status=$2,updated_at=now(),accepted_at=COALESCE($3,accepted_at),
        preparation_minutes=COALESCE($4,preparation_minutes),preparation_ends_at=COALESCE($5,preparation_ends_at),
        prepared_at=COALESCE($6,prepared_at) WHERE id=$1`, [id, target, extra.acceptedAt ?? null, extra.minutes ?? null, extra.endsAt ?? null, extra.preparedAt ?? null]);
      if (target === "ready" && order.fulfilment === "delivery") await db.query("UPDATE operational_deliveries SET ready_at=now() WHERE order_id=$1", [id]);
      if (target === "cancelled") await db.query("UPDATE operational_orders SET cancelled_at=now(),cancelled_by=$2,cancellation_reason=$3 WHERE id=$1", [id, req.operator.id, extra.reason ?? null]);
      await event(db, id, target, req.operator.id);
      return details(db, id);
    });
  }
  route("post", "/orders/:id/accept", ["staff", "manager"], async (req, res) => {
    const { preparationMinutes } = z.object({ preparationMinutes: z.number().int().min(1).max(240) }).strict().parse(req.body);
    const at = new Date();
    res.json(await change(req, "new", "preparing", { acceptedAt: at, minutes: preparationMinutes, endsAt: new Date(at.getTime() + preparationMinutes * 60_000) }));
  });
  route("post", "/orders/:id/ready", ["staff", "manager"], async (req, res) => res.json(await change(req, "preparing", "ready", { preparedAt: new Date() })));
  route("post", "/orders/:id/complete", ["staff", "manager"], async (req, res) => res.json(await change(req, "ready", "completed")));
  route("post", "/orders/:id/cancel", ["customer", "staff", "manager"], async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().min(1).max(500).optional() }).strict().parse(req.body ?? {});
    const order = required(await one(pool, "SELECT status,customer_id FROM operational_orders WHERE id=$1", [uuid.parse(req.params.id)]));
    if (req.operator.role === "customer" && !(await one(pool, "SELECT 1 FROM customer_profiles WHERE id=$1 AND account_id=$2", [order.customer_id, req.operator.id]))) throw deny(403, "Forbidden");
    if (req.operator.role === "customer" && order.status !== "new") throw deny(409, "Customer cancellation is only available before acceptance");
    if (!["new", "preparing", "ready"].includes(order.status)) throw deny(409, "Invalid order transition");
    res.json(await change(req, order.status, "cancelled", { reason }));
  });
  route("post", "/orders/:id/assign-driver", ["staff", "manager"], async (req, res) => {
    const { driverAccountId } = z.object({ driverAccountId: z.number().int().positive() }).strict().parse(req.body);
    const delivery = await transaction(pool, async db => {
      const order = required(await one(db, "SELECT status,fulfilment FROM operational_orders WHERE id=$1 FOR UPDATE", [uuid.parse(req.params.id)]));
      if (order.status !== "ready" || order.fulfilment !== "delivery") throw deny(409, "Only a ready delivery can be assigned");
      if (!(await one(db, "SELECT 1 FROM operational_accounts WHERE id=$1 AND role='driver' AND active=true", [driverAccountId]))) throw deny(400, "Driver is unavailable");
      const row = required(await one(db, "SELECT id,driver_account_id FROM operational_deliveries WHERE order_id=$1 FOR UPDATE", [req.params.id]), "Delivery not found");
      if (row.driver_account_id && row.driver_account_id !== driverAccountId) throw deny(409, "Delivery is already assigned");
      await db.query("UPDATE operational_deliveries SET driver_account_id=$2 WHERE id=$1", [row.id, driverAccountId]);
      await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,'assign_driver','delivery',$2)", [req.operator.id, row.id]);
      return row;
    });
    res.json({ deliveryId: delivery.id, driverAccountId });
  });
  route("get", "/my/deliveries", ["driver"], async (req, res) => res.json({ deliveries: (await pool.query(`SELECT d.id,d.order_id,d.status,d.address,d.contact_phone,d.instructions,d.ready_at,d.delivered_at
    FROM operational_deliveries d JOIN operational_orders o ON o.id=d.order_id WHERE d.driver_account_id=$1 AND o.status IN ('ready','dispatched','delivered') ORDER BY d.ready_at DESC LIMIT 100`, [req.operator.id])).rows }));
  async function deliveryStep(req, expected, target, orderTarget) {
    return transaction(pool, async db => {
      const delivery = required(await one(db, `SELECT d.*,o.status AS order_status FROM operational_deliveries d
        JOIN operational_orders o ON o.id=d.order_id WHERE d.id=$1 AND d.driver_account_id=$2 FOR UPDATE OF d,o`, [uuid.parse(req.params.id), req.operator.id]), "Delivery not found");
      if (delivery.status !== expected || delivery.order_status !== (expected === "ready" ? "ready" : "dispatched")) throw deny(409, "Invalid delivery transition");
      await db.query("UPDATE operational_deliveries SET status=$2,delivered_at=CASE WHEN $2='delivered' THEN now() ELSE delivered_at END WHERE id=$1", [delivery.id, target]);
      if (orderTarget) {
        await db.query("UPDATE operational_orders SET status=$2,updated_at=now(),delivered_at=CASE WHEN $2='delivered' THEN now() ELSE delivered_at END WHERE id=$1", [delivery.order_id, orderTarget]);
        await event(db, delivery.order_id, orderTarget, req.operator.id);
      }
      await db.query("INSERT INTO operational_audit(actor_account_id,action,entity_type,entity_id) VALUES($1,$2,'delivery',$3)", [req.operator.id, `delivery_${target}`, delivery.id]);
      return one(db, "SELECT id,order_id,status,ready_at,delivered_at FROM operational_deliveries WHERE id=$1", [delivery.id]);
    });
  }
  route("post", "/deliveries/:id/pickup", ["driver"], async (req, res) => res.json(await deliveryStep(req, "ready", "picked", "dispatched")));
  route("post", "/deliveries/:id/en-route", ["driver"], async (req, res) => res.json(await deliveryStep(req, "picked", "en_route")));
  route("post", "/deliveries/:id/deliver", ["driver"], async (req, res) => res.json(await deliveryStep(req, "en_route", "delivered", "delivered")));
  registerMessagingRoutes({ route, pool, transaction, mockAllowed: actor => actor.role === "customer" ? prelaunchMockCheckout : mockPaymentEmails.includes(actor.email.toLowerCase()), trustedMutation, publish: messagingHub?.publish, push: messagingPush });
  route("post", "/messages/socket-ticket", ["customer", "staff", "manager", "driver"], async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    if (!messagingHub) throw deny(503, "Messaging temporarily unavailable");
    z.object({}).strict().parse(req.body);
    res.json({ ticket: messagingHub.issueTicket(req.operator, req.tokenHash) });
  });
  route("get", "/messages/push-config", ["customer"], async (_req, res) => res.json({ publicKey: messagingPush?.publicKey ?? null }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof SyntaxError && "body" in error) return res.status(400).json({ error: "Invalid JSON" });
    if (error instanceof ZodError) return res.status(400).json({ error: "Invalid request", fields: error.issues.map(x => x.path.join(".")) });
    if (error instanceof multer.MulterError) return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: "Invalid image" });
    if (error.status) return res.status(error.status).json({ error: error.message });
    if (error.code === "23505") return res.status(409).json({ error: "Conflict" });
    console.error("Request failed", { code: error.code ?? "internal", path: req.path });
    res.status(500).json({ error: "Internal error" });
  });
  return app;
}

export async function startPostgresServer() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const production = process.env.NODE_ENV === "production";
  const origins = [...new Set([process.env.WEB_ORIGIN, process.env.CUSTOMER_ORIGIN, process.env.KIOSK_ORIGIN, process.env.WORKSPACE_ORIGIN].filter(Boolean).flatMap(x => x.split(",")).map(x => x.trim()).filter(Boolean))];
  if (production && (!origins.length || origins.some(x => {
    try { const url = new URL(x); return url.protocol !== "https:" || url.origin !== x; }
    catch { return true; }
  }))) throw new Error("WEB_ORIGIN and CUSTOMER_ORIGIN must contain exact HTTPS origins");
  if (production && (!process.env.BOOTSTRAP_TOKEN || process.env.BOOTSTRAP_TOKEN.length < 32)) throw new Error("BOOTSTRAP_TOKEN must be configured");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30_000 });
  await migrate(pool);
  const mockPaymentEmails = (process.env.MOCK_PAYMENT_TEST_EMAILS ?? "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
  const messagingHub = createMessagingSocketHub(pool, origins);
  const messagingPush = createMessagingPush(pool, { publicKey: process.env.MESSAGE_VAPID_PUBLIC_KEY, privateKey: process.env.MESSAGE_VAPID_PRIVATE_KEY, subject: process.env.MESSAGE_VAPID_SUBJECT });
  const app = createPostgresApp(pool, { origins, kioskOrigin: process.env.KIOSK_ORIGIN ?? "", production, bootstrapToken: process.env.BOOTSTRAP_TOKEN, googleClientId: process.env.GOOGLE_CLIENT_ID ?? "", mockPaymentEmails, prelaunchMockCheckout: process.env.PRELAUNCH_MOCK_CHECKOUT_ENABLED === "true", geoapifyKey: process.env.GEOAPIFY_API_KEY ?? "", messagingHub, messagingPush });
  const server = app.listen(Number(process.env.PORT || 4010), "0.0.0.0", () => console.log("Alibaba operations API listening"));
  messagingHub.attach(server);
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { messagingHub.close(); server.close(() => pool.end().then(() => process.exit(0))); });
  return { app, pool, server };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) startPostgresServer().catch(error => { console.error("Startup failed", { code: error.code ?? "config" }); process.exit(1); });
