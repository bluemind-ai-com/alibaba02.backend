import path from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "./store.js";
import { createApp } from "./app.js";
import { configuredMailer } from "./mail.js";

const base = path.dirname(fileURLToPath(import.meta.url));
const store = openStore(path.resolve(process.env.DATA_DIR || path.join(base, ".data")));
const production = process.env.NODE_ENV === "production";
if (production && !process.env.DATA_DIR) throw new Error("Set DATA_DIR to the persistent disk mount before production deployment.");
const origins = (process.env.WEB_ORIGIN || [5173, 5174, 5175].flatMap(port => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]).join(",")).split(",").map(x => x.trim());
if (production && origins.some(x => !x.startsWith("https://"))) throw new Error("Set WEB_ORIGIN to the HTTPS website origin before production deployment.");
const adminOrigin = process.env.ADMIN_ORIGIN;
if (adminOrigin && (!origins.includes(adminOrigin) || new URL(adminOrigin).origin !== adminOrigin)) throw new Error("ADMIN_ORIGIN must be an exact allowed origin.");
const app = createApp(store, { production, origins, adminOrigin, sendResetEmail: configuredMailer(), staticDirectory: process.env.STATIC_DIR ? path.resolve(process.env.STATIC_DIR) : undefined });
const server = app.listen(Number(process.env.PORT || 4010), production ? "0.0.0.0" : "127.0.0.1", () => console.log(`Ali Baba content API listening on port ${process.env.PORT || 4010}`));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => server.close(() => { store.db.close(); process.exit(0); }));
