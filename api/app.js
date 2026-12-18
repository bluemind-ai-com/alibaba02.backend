import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import multer from "multer";
import sharp from "sharp";
import { z } from "zod";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { contentSchema, imageReferences, publicContent } from "./content.js";
import { hash, passwordHash, passwordMatches, snapshot } from "./store.js";
import { createOperationsRouter } from "./operations.js";

const credentials = z.object({ email: z.email().max(160).transform(x => x.toLowerCase()), password: z.string().min(12).max(128) });
const fail = (res, status, message) => res.status(status).json({ error: message });
const publicUser = row => ({ id: row.id, email: row.email, role: row.role });
export function createApp(store, { production = false, origins = [5173, 5174, 5175].flatMap(port => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]), staticDirectory, adminOrigin, sendResetEmail } = {}) {
  const { db, directory } = store;
  const app = express();
  app.disable("x-powered-by");
  if (production) app.set("trust proxy", 1);
  app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "same-origin" } }));
  app.use(express.json({ limit: "1mb" }));
  const cookieName = production ? "__Host-alibaba_admin" : "alibaba_admin";
  const cookieOptions = { httpOnly: true, secure: production, sameSite: "strict", path: "/", maxAge: 8 * 60 * 60 * 1000 };
  const audit = (user, action) => db.prepare("INSERT INTO audit(user_id,action,created_at) VALUES(?,?,?)").run(user?.id ?? null, action, new Date().toISOString());
  const login = (res, user) => {
    const token = randomBytes(32).toString("hex"), csrf = randomBytes(24).toString("hex");
    db.prepare("DELETE FROM sessions WHERE expires < ?").run(Date.now());
    db.prepare("INSERT INTO sessions(token,user_id,csrf,expires) VALUES(?,?,?,?)").run(hash(token), user.id, csrf, Date.now() + cookieOptions.maxAge);
    res.cookie(cookieName, token, cookieOptions); return { user: publicUser(user), csrf };
  };
  app.use((req, res, next) => {
    const raw = req.headers.cookie?.split(";").map(x => x.trim()).find(x => x.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    if (raw && /^[a-f0-9]{64}$/.test(raw)) req.session = db.prepare("SELECT sessions.*, users.email,users.role,users.active FROM sessions JOIN users ON users.id=sessions.user_id WHERE token=? AND expires>?").get(hash(raw), Date.now());
    if (req.session && !req.session.active) req.session = null;
    next();
  });
  const auth = (req, res, next) => req.session ? next() : fail(res, 401, "يرجى تسجيل الدخول بحساب الإدارة");
  const owner = (req, res, next) => req.session?.role === "owner" ? next() : fail(res, 403, "هذه العملية متاحة للمدير فقط");
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.get("origin");
    if (!origin || !origins.includes(origin)) return fail(res, 403, "مصدر الطلب غير مسموح");
    if (req.session && !["/admin/login", "/admin/setup", "/admin/forgot-password", "/admin/reset-password"].includes(req.path) && req.get("x-csrf-token") !== req.session.csrf) return fail(res, 403, "انتهت صلاحية التحقق. حدّث الصفحة وحاول مجدداً");
    next();
  });
  const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "محاولات كثيرة. حاول بعد 15 دقيقة" } });
  app.get("/api/health", (req, res) => {
    db.prepare("SELECT 1").get();
    res.json({ status: "healthy", database: "connected" });
  });
  app.use("/api/v1", createOperationsRouter(db, { origins }));
  app.get("/api/content", (req, res) => {
    const row = db.prepare("SELECT published,published_revision,published_at FROM content WHERE id=1").get();
    res.json({ content: publicContent(JSON.parse(row.published)), revision: row.published_revision, publishedAt: row.published_at, managedMenu: row.published_revision > 1 });
  });
  app.get("/api/admin/session", (req, res) => res.json({ user: req.session ? { id: req.session.user_id, email: req.session.email, role: req.session.role } : null, csrf: req.session?.csrf ?? "", setupRequired: !db.prepare("SELECT id FROM users LIMIT 1").get() }));
  app.post("/api/admin/setup", loginLimit, async (req, res) => {
    if (db.prepare("SELECT id FROM users LIMIT 1").get()) return fail(res, 409, "تم إعداد حساب الإدارة مسبقاً");
    const input = credentials.extend({ token: z.string().min(32).max(200) }).parse(req.body);
    const a = Buffer.from(hash(input.token)), b = Buffer.from(hash(store.setupToken));
    if (!store.setupToken || !timingSafeEqual(a, b)) return fail(res, 403, "رمز التهيئة غير صحيح");
    const password = await passwordHash(input.password);
    // Recheck after the asynchronous password derivation to prevent two first owners.
    if (db.prepare("SELECT id FROM users LIMIT 1").get()) return fail(res, 409, "تم إعداد حساب الإدارة مسبقاً");
    const row = db.prepare("INSERT INTO users(email,password,role) VALUES(?,?, 'owner')").run(input.email, password);
    store.setupToken = "";
    if (existsSync(store.tokenPath)) unlinkSync(store.tokenPath);
    const user = { id: Number(row.lastInsertRowid), email: input.email, role: "owner" };
    audit(user, "setup"); res.json(login(res, user));
  });
  app.post("/api/admin/login", loginLimit, async (req, res) => {
    const input = credentials.parse(req.body);
    const user = db.prepare("SELECT * FROM users WHERE email=? AND active=1").get(input.email);
    const encoded = user?.password ?? await passwordHash("invalid-password-placeholder");
    if (!await passwordMatches(input.password, encoded) || !user) { audit(null, "login_failed"); return fail(res, 401, "البريد أو كلمة المرور غير صحيحين"); }
    audit(user, "login"); res.json(login(res, user));
  });
  app.post("/api/admin/logout", auth, (req, res) => { db.prepare("DELETE FROM sessions WHERE token=?").run(req.session.token); res.clearCookie(cookieName, { ...cookieOptions, maxAge: undefined }); res.json({ success: true }); });
  const resetLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "محاولات كثيرة. حاول بعد 15 دقيقة" } });
  app.post("/api/admin/forgot-password", resetLimit, async (req, res) => {
    const { email } = z.object({ email: credentials.shape.email }).parse(req.body);
    if (!sendResetEmail || !adminOrigin) return fail(res, 503, "استعادة كلمة المرور غير متاحة حالياً. تواصل مع مدير النظام");
    const user = db.prepare("SELECT id,email FROM users WHERE email=? AND active=1").get(email);
    db.prepare("DELETE FROM password_resets WHERE expires<=?").run(Date.now());
    if (user) {
      const token = randomBytes(32).toString("hex");
      db.prepare("INSERT INTO password_resets(token,user_id,expires) VALUES(?,?,?)").run(hash(token), user.id, Date.now() + 20 * 60 * 1000);
      const url = new URL("/", adminOrigin);
      url.hash = `reset=${token}`;
      try { await sendResetEmail({ to: user.email, url: url.href }); audit(user, "password_reset_requested"); }
      catch { db.prepare("DELETE FROM password_resets WHERE token=?").run(hash(token)); audit(user, "password_reset_delivery_failed"); }
    }
    res.json({ success: true, message: "إذا كان البريد مرتبطاً بحساب مصرّح له، ستصلك تعليمات الاستعادة. تحقق أيضاً من البريد غير المرغوب فيه." });
  });
  app.post("/api/admin/reset-password", loginLimit, async (req, res) => {
    const input = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/), password: credentials.shape.password }).parse(req.body);
    const row = db.prepare("SELECT r.user_id FROM password_resets r JOIN users u ON u.id=r.user_id WHERE r.token=? AND r.expires>? AND u.active=1").get(hash(input.token), Date.now());
    if (!row) return fail(res, 400, "الرابط غير صالح أو انتهت صلاحيته. اطلب رابطاً جديداً");
    const password = await passwordHash(input.password);
    db.exec("BEGIN IMMEDIATE");
    try {
      const used = db.prepare("DELETE FROM password_resets WHERE token=? AND expires>? AND EXISTS(SELECT 1 FROM users WHERE id=? AND active=1)").run(hash(input.token), Date.now(), row.user_id);
      if (!used.changes) { db.exec("ROLLBACK"); return fail(res, 400, "الرابط غير صالح أو انتهت صلاحيته. اطلب رابطاً جديداً"); }
      db.prepare("UPDATE users SET password=? WHERE id=?").run(password, row.user_id);
      db.prepare("DELETE FROM sessions WHERE user_id=?").run(row.user_id);
      db.prepare("DELETE FROM password_resets WHERE user_id=?").run(row.user_id);
      audit({ id: row.user_id }, "password_reset_completed");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    res.clearCookie(cookieName, { ...cookieOptions, maxAge: undefined });
    res.json({ success: true });
  });
  app.get("/api/admin/content", auth, (req, res) => res.json(snapshot(db)));
  app.get("/api/admin/preview", auth, (req, res) => { const state = snapshot(db); res.json({ ...state, content: publicContent(state.content) }); });
  app.put("/api/admin/content", auth, (req, res) => {
    const { revision, content } = z.object({ revision: z.number().int().positive(), content: contentSchema }).parse(req.body);
    for (const url of imageReferences(content)) if (!db.prepare("SELECT id FROM media WHERE url=?").get(url)) return fail(res, 400, "إحدى الصور غير موجودة. ارفعها مجدداً");
    const result = db.prepare("UPDATE content SET draft=?,revision=revision+1 WHERE id=1 AND revision=?").run(JSON.stringify(content), revision);
    if (!result.changes) return fail(res, 409, "تم تعديل المحتوى من جلسة أخرى. احتفظ بنصك وحدّث النسخة قبل الحفظ");
    audit({ id: req.session.user_id }, "save_draft"); res.json(snapshot(db));
  });
  app.post("/api/admin/publish", auth, owner, (req, res) => {
    const { revision } = z.object({ revision: z.number().int().positive() }).parse(req.body);
    const result = db.prepare("UPDATE content SET published=draft,published_revision=revision,published_at=? WHERE id=1 AND revision=?").run(new Date().toISOString(), revision);
    if (!result.changes) return fail(res, 409, "تغيّرت المسودة. احفظها وراجع المعاينة قبل النشر");
    audit({ id: req.session.user_id }, "publish"); res.json(snapshot(db));
  });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 }, fileFilter: (req, file, done) => done(null, ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) });
  app.post("/api/admin/media", auth, rateLimit({ windowMs: 60000, limit: 30, message: { error: "انتظر قليلاً قبل رفع صور أخرى" } }), upload.single("image"), async (req, res) => {
    if (!req.file) return fail(res, 400, "اختر صورة JPG أو PNG أو WebP حتى 8 ميغابايت");
    const id = randomUUID(), url = `/media/${id}.webp`;
    try {
      const pipeline = sharp(req.file.buffer, { limitInputPixels: 24000000 });
      const metadata = await pipeline.metadata();
      if (!["jpeg", "png", "webp"].includes(metadata.format) || (metadata.pages || 1) > 1) return fail(res, 400, "اختر صورة ثابتة بصيغة JPG أو PNG أو WebP");
      await pipeline.rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true }).webp({ quality: 85 }).toFile(path.join(directory, "uploads", `${id}.webp`));
    }
    catch { return fail(res, 400, "تعذّرت قراءة الصورة. استخدم JPG أو PNG أو WebP بحجم أصغر"); }
    db.prepare("INSERT INTO media(id,url,created_at) VALUES(?,?,?)").run(id, url, new Date().toISOString());
    audit({ id: req.session.user_id }, "upload_image"); res.status(201).json({ url });
  });
  app.get("/media/:file", (req, res) => {
    if (!/^[a-f0-9-]{36}\.webp$/.test(req.params.file)) return res.sendStatus(404);
    const row = db.prepare("SELECT published FROM content WHERE id=1").get();
    const url = `/media/${req.params.file}`;
    if (!req.session && !imageReferences(publicContent(JSON.parse(row.published))).has(url)) return res.sendStatus(404);
    res.set("Cache-Control", "private, no-store"); res.sendFile(req.params.file, { root: path.join(directory, "uploads"), dotfiles: "allow" });
  });
  app.get("/api/admin/users", auth, owner, (req, res) => res.json({ users: db.prepare("SELECT id,email,role,active FROM users ORDER BY id").all() }));
  app.post("/api/admin/users", auth, owner, async (req, res) => {
    const input = credentials.extend({ role: z.enum(["owner", "editor"]) }).parse(req.body);
    if (db.prepare("SELECT id FROM users WHERE email=?").get(input.email)) return fail(res, 409, "هذا البريد مستخدم مسبقاً");
    db.prepare("INSERT INTO users(email,password,role) VALUES(?,?,?)").run(input.email, await passwordHash(input.password), input.role);
    audit({ id: req.session.user_id }, "create_user"); res.status(201).json({ success: true });
  });
  app.patch("/api/admin/users/:id", auth, owner, (req, res) => {
    const input = z.object({ active: z.boolean() }).parse(req.body);
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id === req.session.user_id) return fail(res, 400, "لا يمكنك تعطيل حسابك الحالي");
    db.prepare("UPDATE users SET active=? WHERE id=?").run(input.active ? 1 : 0, id);
    if (!input.active) db.prepare("DELETE FROM sessions WHERE user_id=?").run(id);
    audit({ id: req.session.user_id }, "change_user_access"); res.json({ success: true });
  });
  if (staticDirectory) {
    app.use(express.static(staticDirectory, { index: false }));
    app.get("/{*path}", (req, res, next) => req.path.startsWith("/api/") || req.path.startsWith("/media/") ? next() : res.sendFile(path.join(staticDirectory, "index.html")));
  }
  app.use((error, req, res, next) => {
    if (error instanceof z.ZodError) return fail(res, 400, error.issues.find(x => x.code === "custom")?.message ?? "راجع الحقول المطلوبة وحدود النصوص والأسعار");
    if (error instanceof multer.MulterError) return fail(res, 400, "حجم الصورة يتجاوز 8 ميغابايت أو عدد الملفات غير مسموح");
    if (error?.type === "entity.too.large") return fail(res, 413, "حجم البيانات أكبر من المسموح");
    if (error?.status === 404) return res.sendStatus(404);
    if (res.headersSent) return next(error);
    console.error("Ali Baba API failure", error.name, error.code || "");
    return fail(res, 500, "تعذّر إكمال العملية. لم يتم تأكيد أي تغيير، حاول مجدداً");
  });
  return app;
}
