import { DatabaseSync } from "node:sqlite";
import { randomBytes, scrypt as derive, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import { mkdirSync, existsSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { initialContent } from "./content.js";

const scrypt = promisify(derive);
export const hash = value => createHash("sha256").update(value).digest("hex");
export async function passwordHash(password) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${Buffer.from(await scrypt(password, salt, 64)).toString("hex")}`;
}
export async function passwordMatches(password, encoded) {
  const [salt, key] = encoded.split(":");
  const candidate = Buffer.from(await scrypt(password, salt, 64));
  return timingSafeEqual(candidate, Buffer.from(key, "hex"));
}
export function openStore(directory) {
  mkdirSync(path.join(directory, "uploads"), { recursive: true });
  const db = new DatabaseSync(path.join(directory, "content.sqlite"));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), csrf TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS content (id INTEGER PRIMARY KEY CHECK(id=1), draft TEXT NOT NULL, published TEXT NOT NULL, revision INTEGER NOT NULL, published_revision INTEGER NOT NULL, published_at TEXT);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS password_resets (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
  `);
  db.prepare("INSERT OR IGNORE INTO content(id,draft,published,revision,published_revision) VALUES(1,?,?,1,1)").run(JSON.stringify(initialContent), JSON.stringify(initialContent));
  const tokenPath = path.join(directory, "setup-token");
  let setupToken = process.env.ADMIN_SETUP_TOKEN || "";
  if (!db.prepare("SELECT id FROM users LIMIT 1").get()) {
    if (!setupToken && existsSync(tokenPath)) setupToken = readFileSync(tokenPath, "utf8").trim();
    if (!setupToken) { setupToken = randomBytes(32).toString("hex"); writeFileSync(tokenPath, setupToken, { mode: 0o600 }); }
  } else if (existsSync(tokenPath)) unlinkSync(tokenPath);
  return { db, directory, setupToken, tokenPath };
}
export function snapshot(db) {
  const row = db.prepare("SELECT * FROM content WHERE id=1").get();
  return { content: JSON.parse(row.draft), revision: row.revision, publishedRevision: row.published_revision, publishedAt: row.published_at };
}
