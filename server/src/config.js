// All configuration comes from environment variables (see deploy/.env.example).
// Prices and free minutes live in the database `settings` table so the owner can change
// them from the admin panel; the values here are only their first defaults.
import { fileURLToPath } from "node:url";
import path from "node:path";

const env = process.env;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROD = env.NODE_ENV === "production";

function need(name) {
  const v = (env[name] || "").trim();
  if (!v && PROD) throw new Error(`Missing required environment variable ${name}`);
  return v;
}
const flag = (name) => !PROD && env[name] === "1";   // dev mocks can never switch on in production

export const config = {
  prod: PROD,
  port: Number(env.PORT || 3000),
  host: env.HOST || "0.0.0.0",
  origin: (need("PUBLIC_ORIGIN") || "http://localhost:3000").replace(/\/+$/, ""),
  secret: need("APP_SECRET") || "dev-only-secret-change-me-dev-only-secret",
  dbPath: env.DB_PATH || path.join(ROOT, "data", "asman.db"),
  backupDir: env.BACKUP_DIR || path.join(ROOT, "data", "backups"),
  gameHtml: env.GAME_HTML || path.join(ROOT, "..", "dist", "index.html"),
  fontsDir: env.FONTS_DIR || path.join(ROOT, "..", "assets", "fonts", "arkan"),
  iconsDir: env.ICONS_DIR || path.join(ROOT, "..", "assets", "icons"),
  adminDir: path.join(ROOT, "admin"),
  // optional link in the landing page footer (your Telegram, Facebook page, GitHub…); must be https://
  contactUrl: /^https:\/\/\S+$/.test((env.CONTACT_URL || "").trim()) ? env.CONTACT_URL.trim() : "",

  mapsKey: need("GOOGLE_MAPS_KEY"),
  // the Referer sent with the root request (the key is usually restricted to your site); default PUBLIC_ORIGIN/
  mapsReferer: (env.GOOGLE_MAPS_REFERER || "").trim(),
  oauthClientId: env.GOOGLE_OAUTH_CLIENT_ID || "",
  oauthClientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET || "",

  waylToken: need("WAYL_TOKEN"),
  waylEnv: env.WAYL_ENV === "live" ? "live" : "test",
  waylApi: (env.WAYL_API || "https://api.thewayl.com").replace(/\/+$/, ""),

  mock: {
    google: flag("DEV_MOCK_GOOGLE"),
    wayl: flag("DEV_MOCK_WAYL"),
    weather: flag("DEV_MOCK_WEATHER"),
    media: flag("DEV_MOCK_MEDIA"),          // radio search + live TV lookup
  },
};

if (PROD) {
  if (!config.origin.startsWith("https://")) throw new Error("PUBLIC_ORIGIN must be https:// in production");
  if (config.secret.length < 32) throw new Error("APP_SECRET must be at least 32 characters");
}
config.secureCookies = config.origin.startsWith("https://");
config.googleLoginEnabled = Boolean(config.oauthClientId && config.oauthClientSecret) || config.mock.google;

// Defaults for the editable settings (admin panel → ڕێکخستنەکان).
export const DEFAULT_SETTINGS = {
  freeAnonMinutes: 0,          // without an account, once per device (owner: none; play starts after Gmail sign-in)
  freeAccountMinutes: 15,      // after Gmail sign-in, once per account (and once per device)
  googleRootUsd: 0.006,        // Photorealistic 3D Tiles: $6.00 per 1,000 root requests (0–100k / month)
  usdToIqd: 1500,              // what one dollar of Google's bill costs you in dinars
  minProfitPct: 50,            // your profit on top of Google's cost (covers server, domain, Wayl fee), even on the biggest package
  pricePerHourIqd: 0,          // optional extra charge per hour of flying (0 = only Google cost + profit)
  avgSessionHours: 1,          // for the "≈ hours" estimate: play time per map session (a session lasts up to 3 h)
  rootReuseMinutes: 170,       // a Google session is valid 3 h; reuse it for this long
  dailyRootCap: 3000,          // safety cap on billable Google sessions per day (Google's own limit: 10,000)
  anonDevicesPerIpDay: 20,     // new free devices allowed per IP per day (mobile carriers share IPs)
  // Google's per-project limit on 3D tile requests per minute ("3D Tiles renderer requests per minute" in the
  // Cloud console quotas; 12,000 until Google raises it). Shared out between the players flying (tiles.js).
  tileQuotaPerMin: 12000,
  tileQuotaUsePct: 80,         // stay this far under it (players do not all report at the same moment)
  tileBudgetMax: 3000,         // most tiles/min one player may ask for, even when the map is quiet
  tileBudgetMin: 30,           // least, even when far too many play for the quota
  // top speed grows with flying time (owner: an airliner's speed first, then step by step up to 5000 km/h):
  // the first value from the start, the next one after every speedStepHours of flying (0 = all at once)
  speedLevels: [950, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000],
  speedStepHours: 3,
  packages: [
    { id: "p3",  amount: 3000,  bonusPct: 0 },
    { id: "p10", amount: 10000, bonusPct: 5 },
    { id: "p20", amount: 20000, bonusPct: 10 },
  ],
};
