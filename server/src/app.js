// HTTP server: serves the game and the admin panel, and the JSON API under /api.
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";
import { db, now, getSettings } from "./db.js";
import { hashIp, sha256, randomToken } from "./security.js";
import { pricing } from "./billing.js";
import { registerPlayerRoutes } from "./routes-player.js";
import { registerAuthRoutes } from "./routes-auth.js";
import { registerPayRoutes } from "./routes-pay.js";
import { registerAdminRoutes } from "./routes-admin.js";
import { registerMultiplayer } from "./multiplayer.js";
import { registerSocialRoutes } from "./social.js";
import { registerDesktopRoutes } from "./desktop.js";

import { COOKIE, cookieOpts } from "./cookies.js";
export { COOKIE, cookieOpts, byDevice } from "./cookies.js";

/* ---------------- static pages with a strict Content-Security-Policy ---------------- */
function inlineScriptHashes(html) {
  const out = [];
  for (const m of html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
    const attrs = m[1] || "";
    if (/\bsrc=/.test(attrs) || /type="text\/plain"/.test(attrs) || !m[2].trim()) continue;
    // browsers hash the script text after the HTML parser turned CRLF into LF
    const text = m[2].replace(/\r\n?/g, "\n");
    out.push(`'sha256-${crypto.createHash("sha256").update(text).digest("base64")}'`);
  }
  return out;
}
const pages = new Map();
const escAttr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function loadPage(file, cspFor, fill = (h) => h) {
  const st = fs.statSync(file);
  const hit = pages.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit;
  const html = fill(fs.readFileSync(file, "utf8"));
  const page = { mtime: st.mtimeMs, html, csp: cspFor(inlineScriptHashes(html)) };
  pages.set(file, page);
  return page;
}
const GAME_CSP = (hashes) => [
  "default-src 'self'",
  // 'unsafe-eval': Cesium's Viewer widgets use Knockout, which compiles its bindings at runtime
  `script-src 'self' ${hashes.join(" ")} https://cdn.jsdelivr.net 'unsafe-eval' 'wasm-unsafe-eval'`,
  "worker-src 'self' blob: https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
  "font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net",
  // assets.ion.cesium.com: Google's logo in the map credit (Cesium's GoogleMaps.getDefaultCredit() links it there)
  "img-src 'self' data: blob: https://cdn.jsdelivr.net https://tile.googleapis.com https://maps.gstatic.com https://assets.ion.cesium.com",
  `connect-src 'self' ${config.origin.replace(/^http/, "ws")} blob: data: https://tile.googleapis.com https://cdn.jsdelivr.net`,
  // the in-game radio plays stations from anywhere in the world (audio only, https only)
  "media-src 'self' blob: https:",
  // live TV over Makkah and Madinah: the official channels' YouTube live player
  "frame-src https://www.youtube-nocookie.com https://www.youtube.com",
  "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join("; ");
const ADMIN_CSP = () => [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join("; ");

/* ---------------- device + user for every API call ---------------- */
function loadDevice(req, reply) {
  const raw = req.cookies[COOKIE.device];
  const t = now();
  if (raw && raw.length >= 30 && raw.length <= 64) {
    const d = db.prepare("SELECT * FROM devices WHERE id = ?").get(sha256(raw));
    if (d) { db.prepare("UPDATE devices SET last_seen = ? WHERE id = ?").run(t, d.id); return { ...d, last_seen: t }; }
  }
  // new device: limit how many free trials one IP can start per day (mobile carriers share IPs, so not too strict)
  const token = randomToken(24), id = sha256(token), ip = hashIp(req.ip);
  const s = getSettings();
  const recent = db.prepare("SELECT COUNT(*) n FROM devices WHERE ip_hash = ? AND created_at > ?").get(ip, t - 86400e3).n;
  const free = recent < s.anonDevicesPerIpDay ? pricing().freeAnonSeconds : 0;
  db.prepare("INSERT INTO devices(id, ip_hash, anon_free_left_s, created_at, last_seen) VALUES (?,?,?,?,?)").run(id, ip, free, t, t);
  reply.setCookie(COOKIE.device, token, cookieOpts(2 * 365 * 86400));
  return db.prepare("SELECT * FROM devices WHERE id = ?").get(id);
}

export function loadUser(req) {
  const raw = req.cookies[COOKIE.session];
  if (!raw || raw.length > 64) return null;
  const s = db.prepare("SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?").get(sha256(raw), now());
  if (!s) return null;
  return db.prepare("SELECT * FROM users WHERE id = ?").get(s.user_id) || null;
}

const SESSION_DAYS = 30;
// a new 30-day session; returns the raw token (only its hash is stored)
export function issueSession(req, userId, deviceId) {
  const token = randomToken(32), t = now();
  db.prepare("INSERT INTO sessions(token_hash, user_id, created_at, expires_at, ip_hash) VALUES (?,?,?,?,?)")
    .run(sha256(token), userId, t, t + SESSION_DAYS * 86400e3, hashIp(req.ip));
  db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").run(t, userId);
  if (deviceId) db.prepare("UPDATE devices SET user_id = ? WHERE id = ?").run(userId, deviceId);
  return token;
}

export function startSession(reply, req, userId, deviceId) {
  reply.setCookie(COOKIE.session, issueSession(req, userId, deviceId), cookieOpts(SESSION_DAYS * 86400));
}

// Only real players count: Gmail accounts, not device cookies (bots and crawlers make a new device on every request).
export function onlineStats() {
  return {
    online: db.prepare("SELECT COUNT(*) n FROM users WHERE status = 'active' AND last_seen > ?").get(now() - 90e3).n,
    visitors: db.prepare("SELECT COUNT(*) n FROM users WHERE status = 'active'").get().n,
  };
}

/* ---------------- app ---------------- */
export async function buildApp() {
  const app = Fastify({
    trustProxy: true,          // only Caddy can reach the app (the port is not published)
    bodyLimit: 64 * 1024,
    logger: {
      level: config.prod ? "info" : "warn",
      redact: ["req.headers.cookie", "req.headers.authorization", "req.headers[\"x-wayl-signature-256\"]"],
    },
  });
  await app.register(cookie);
  // Per-IP ceiling only against floods: Iraqi mobile carriers put many players behind one IP (CGNAT).
  // Per-player limits use the device cookie instead (byDevice below).
  await app.register(rateLimit, { global: true, max: 1500, timeWindow: "1 minute", keyGenerator: (r) => r.ip });

  // security headers on everything
  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "strict-origin-when-cross-origin");   // Google needs the site origin as referrer
    reply.header("X-Frame-Options", "DENY");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    if (req.url.startsWith("/api/") && !reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store");
    return payload;
  });

  // CSRF: state-changing API calls must be JSON from our own origin (the Wayl webhook is signed instead)
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/") || req.method === "GET" || req.method === "HEAD") return;
    if (req.url.startsWith("/api/pay/webhook")) return;
    const origin = req.headers.origin;
    const ct = String(req.headers["content-type"] || "");
    if (origin !== config.origin || !ct.startsWith("application/json")) {
      return reply.code(403).send({ error: "forbidden" });
    }
  });

  // device + user for player routes
  app.decorateRequest("device", null);
  app.decorateRequest("user", null);
  app.addHook("preHandler", async (req, reply) => {
    if (!req.url.startsWith("/api/") || req.url.startsWith("/api/admin") || req.url.startsWith("/api/pay/webhook") || req.url.startsWith("/api/geo/") || req.url.startsWith("/api/logo/")) return;
    req.device = loadDevice(req, reply);
    req.user = loadUser(req);
    if (req.user) db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").run(now(), req.user.id);
  });

  app.get("/", async (req, reply) => {
    const p = loadPage(config.gameHtml, GAME_CSP, (h) => h.replace("__CONTACT_URL__", escAttr(config.contactUrl)));
    reply.header("Content-Security-Policy", p.csp).header("Cache-Control", "no-cache").type("text/html; charset=utf-8").send(p.html);
  });
  app.get("/admin", async (req, reply) => {
    const p = loadPage(path.join(config.adminDir, "index.html"), ADMIN_CSP);
    reply.header("Content-Security-Policy", p.csp).header("Cache-Control", "no-store").header("X-Robots-Tag", "noindex").type("text/html; charset=utf-8").send(p.html);
  });
  for (const [file, type] of [["admin.js", "application/javascript"], ["admin.css", "text/css"]]) {
    app.get(`/admin/${file}`, async (req, reply) => {
      reply.header("Cache-Control", "no-cache").type(`${type}; charset=utf-8`).send(fs.readFileSync(path.join(config.adminDir, file), "utf8"));
    });
  }
  // the game's font files (Arkan Lyon Arabic Display, 4 weights)
  app.get("/fonts/:file", async (req, reply) => {
    const f = String(req.params.file);
    if (!/^[a-z0-9-]+\.woff2$/.test(f)) return reply.code(404).send();
    let buf;
    try { buf = fs.readFileSync(path.join(config.fontsDir, f)); } catch { return reply.code(404).send(); }
    reply.header("Cache-Control", "public, max-age=31536000, immutable").type("font/woff2").send(buf);
  });
  // "Add to Home Screen": the game opens full screen, without the browser's bars (the only way on iPhone)
  app.get("/manifest.webmanifest", async (req, reply) => {
    reply.header("Cache-Control", "public, max-age=3600").type("application/manifest+json").send(JSON.stringify({
      name: "ئاسمانی کوردستان", short_name: "ئاسمان", lang: "ckb", dir: "rtl", start_url: "/", scope: "/",
      display: "fullscreen", display_override: ["fullscreen", "standalone"], orientation: "landscape",
      background_color: "#0b1118", theme_color: "#0b1118",
      icons: [
        { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
        { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    }));
  });
  app.get("/icons/:file", async (req, reply) => {
    const f = String(req.params.file);
    if (!/^icon-[a-z0-9-]+\.png$/.test(f)) return reply.code(404).send();
    let buf;
    try { buf = fs.readFileSync(path.join(config.iconsDir, f)); } catch { return reply.code(404).send(); }
    reply.header("Cache-Control", "public, max-age=604800").type("image/png").send(buf);
  });
  app.get("/robots.txt", async (req, reply) => reply.type("text/plain").send("User-agent: *\nDisallow: /admin\nDisallow: /api/\n"));
  app.get("/healthz", async () => ({ ok: true }));

  await registerMultiplayer(app);
  registerPlayerRoutes(app);
  registerSocialRoutes(app);
  registerAuthRoutes(app);
  registerDesktopRoutes(app);
  registerPayRoutes(app);
  registerAdminRoutes(app);

  app.setErrorHandler((err, req, reply) => {
    if (err.statusCode === 429) return reply.code(429).send({ error: "rate_limited" });
    if (err.validation) return reply.code(400).send({ error: "bad_request" });
    req.log.error(err);
    reply.code(err.statusCode && err.statusCode < 500 ? err.statusCode : 500).send({ error: "server_error" });
  });
  return app;
}
