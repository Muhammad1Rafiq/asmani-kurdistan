// Admin panel API. Login needs username + password + a 6-digit code from an authenticator app.
import { config, DEFAULT_SETTINGS } from "./config.js";
import { db, now, dayOf, getSettings, saveSettings } from "./db.js";
import { verifyPassword, checkTotp, randomToken, sha256, hashIp } from "./security.js";
import { pricing, moveCredit, rootsToday, speedFor } from "./billing.js";
import { onlineStats } from "./app.js";
import { COOKIE, cookieOpts } from "./cookies.js";
import { reconcile } from "./routes-pay.js";
import { tileStats, tileHistory } from "./tiles.js";

const ADMIN_HOURS = 8;
const LOCK_AFTER = 5, LOCK_MS = 30 * 60e3;

function audit(req, action, target, detail) {
  db.prepare("INSERT INTO audit(admin_id, action, target, detail, ip_hash, created_at) VALUES (?,?,?,?,?,?)")
    .run(req.admin ? req.admin.id : null, action, target == null ? null : String(target), detail == null ? null : JSON.stringify(detail), hashIp(req.ip), now());
}

function loadAdmin(req) {
  const raw = req.cookies[COOKIE.admin];
  if (!raw || raw.length > 64) return null;
  const s = db.prepare("SELECT admin_id FROM admin_sessions WHERE token_hash = ? AND expires_at > ?").get(sha256(raw), now());
  return s ? db.prepare("SELECT id, username FROM admins WHERE id = ?").get(s.admin_id) : null;
}

const milli = (v) => Math.round((v || 0)) / 1000;

export function registerAdminRoutes(app) {
  app.register(async (scope) => {
    scope.decorateRequest("admin", null);
    scope.addHook("preHandler", async (req, reply) => {
      if (req.url === "/api/admin/login") return;
      req.admin = loadAdmin(req);
      if (!req.admin) return reply.code(401).send({ error: "login" });
    });

    scope.post("/api/admin/login", { config: { rateLimit: { max: 8, timeWindow: "15 minutes" } } }, async (req, reply) => {
      const b = req.body || {};
      const a = db.prepare("SELECT * FROM admins WHERE username = ?").get(String(b.username || "").slice(0, 64));
      if (a && a.locked_until > now()) return reply.code(429).send({ error: "locked" });
      const pwOk = await verifyPassword(String(b.password || ""), a && a.password_hash);
      const step = a && pwOk ? checkTotp(a.totp_secret, String(b.code || "").trim(), a.totp_last_step) : 0;
      if (!a || !pwOk || !step) {
        if (a) {
          const n = a.failed_logins + 1;
          db.prepare("UPDATE admins SET failed_logins = ?, locked_until = ? WHERE id = ?").run(n >= LOCK_AFTER ? 0 : n, n >= LOCK_AFTER ? now() + LOCK_MS : 0, a.id);
        }
        req.log.warn({ user: String(b.username || "").slice(0, 64) }, "admin login failed");
        audit(req, "login_failed", b.username && String(b.username).slice(0, 64));
        return reply.code(401).send({ error: "bad_login" });
      }
      const token = randomToken(32), t = now();
      db.prepare("UPDATE admins SET failed_logins = 0, locked_until = 0, totp_last_step = ?, last_login = ? WHERE id = ?").run(step, t, a.id);
      db.prepare("INSERT INTO admin_sessions(token_hash, admin_id, created_at, expires_at, ip_hash) VALUES (?,?,?,?,?)")
        .run(sha256(token), a.id, t, t + ADMIN_HOURS * 3600e3, hashIp(req.ip));
      reply.setCookie(COOKIE.admin, token, cookieOpts(ADMIN_HOURS * 3600, "strict"));
      req.admin = a; audit(req, "login");
      return { username: a.username };
    });

    scope.post("/api/admin/logout", async (req, reply) => {
      db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(sha256(req.cookies[COOKIE.admin]));
      reply.clearCookie(COOKIE.admin, { path: "/" });
      return { ok: true };
    });

    scope.get("/api/admin/me", async (req) => ({ username: req.admin.username, wayl: config.waylEnv, mocks: config.mock }));

    /* ---------- dashboard ---------- */
    scope.get("/api/admin/summary", async () => {
      const t = now(), today = dayOf(t);
      const dayStart = Date.parse(today + "T00:00:00+03:00");
      const monthStart = Date.parse(today.slice(0, 8) + "01T00:00:00+03:00");
      const one = (sql, ...a) => db.prepare(sql).get(...a);
      const users = one(`SELECT COUNT(*) total, SUM(email_verified) verified, SUM(google_sub IS NOT NULL) google,
                          SUM(created_at >= ?) today, SUM(created_at >= ?) week, SUM(balance_milli) outstanding FROM users`, dayStart, t - 7 * 86400e3);
      const pay = one(`SELECT COUNT(*) n, COALESCE(SUM(amount_iqd),0) revenue, COALESCE(SUM(commission_iqd),0) commission,
                        COALESCE(SUM(credit_milli),0) credit, COUNT(DISTINCT user_id) payers FROM payments WHERE status = 'paid'`);
      const payToday = one("SELECT COALESCE(SUM(amount_iqd),0) revenue, COUNT(*) n FROM payments WHERE status = 'paid' AND paid_at >= ?", dayStart);
      const roots = one(`SELECT COUNT(*) n, COALESCE(SUM(cost_milli),0) cost, COALESCE(SUM(charged_milli),0) charged,
                          COALESCE(SUM(CASE WHEN mode = 'paid' THEN cost_milli END),0) paidCost,
                          COALESCE(SUM(CASE WHEN mode != 'paid' THEN cost_milli END),0) freeCost,
                          SUM(created_at >= ?) month FROM tile_sessions`, monthStart);
      const time = one(`SELECT COALESCE(SUM(seconds),0) s, COALESCE(SUM(charged_milli),0) charged,
                         COALESCE(SUM(CASE WHEN mode='paid' THEN seconds END),0) paidS,
                         COALESCE(SUM(CASE WHEN mode!='paid' THEN seconds END),0) freeS,
                         COALESCE(SUM(CASE WHEN day = ? THEN seconds END),0) todayS FROM usage`, today);
      const adjust = one("SELECT COALESCE(SUM(delta_milli),0) d FROM ledger WHERE kind = 'admin'");
      const consumed = roots.charged + time.charged;
      const series = db.prepare(`
        WITH RECURSIVE d(day) AS (SELECT date(?, '-29 days') UNION ALL SELECT date(day, '+1 day') FROM d WHERE day < ?)
        SELECT d.day,
          (SELECT COALESCE(SUM(amount_iqd),0) FROM payments WHERE status='paid' AND date(paid_at/1000 + 10800, 'unixepoch') = d.day) revenue,
          (SELECT COUNT(*) FROM tile_sessions WHERE date(created_at/1000 + 10800, 'unixepoch') = d.day) roots,
          (SELECT COALESCE(SUM(seconds),0) FROM usage WHERE usage.day = d.day) seconds,
          (SELECT COUNT(*) FROM users WHERE date(created_at/1000 + 10800, 'unixepoch') = d.day) signups,
          (SELECT peak FROM tile_days WHERE tile_days.day = d.day) tilePeak,
          (SELECT CAST(SUM(tiles) * 60 / SUM(seconds) AS INTEGER) FROM tile_usage WHERE tile_usage.day = d.day AND seconds > 0) tileAvg
        FROM d`).all(today, today);
      const p = pricing(), s = getSettings();
      return {
        online: onlineStats(),
        users: { total: users.total, verified: users.verified || 0, google: users.google || 0, today: users.today || 0, week: users.week || 0, payers: pay.payers },
        money: {
          revenue: pay.revenue, revenueToday: payToday.revenue, payments: pay.n, paymentsToday: payToday.n,
          commission: pay.commission, creditSold: milli(pay.credit), creditAdjusted: milli(adjust.d),
          outstanding: milli(users.outstanding), consumed: milli(consumed),
          googleCost: milli(roots.cost), googleCostPaid: milli(roots.paidCost), googleCostFree: milli(roots.freeCost),
          // profit on what players have actually used so far
          profitRealized: milli(consumed - roots.paidCost),
          // cash in hand: money received minus Wayl's fee minus everything Google billed (free players included)
          cashNet: pay.revenue - pay.commission - milli(roots.cost),
        },
        google: { rootsTotal: roots.n, rootsToday: rootsToday(), rootsMonth: roots.month || 0, dailyCap: s.dailyRootCap, freeMonthly: 1000, googleDailyLimit: 10000 },
        tiles: { ...tileStats(), history: tileHistory(today, series[0].day) },
        flight: { hours: time.s / 3600, paidHours: time.paidS / 3600, freeHours: time.freeS / 3600, todayHours: time.todayS / 3600 },
        pricing: { sessionCost: milli(p.rootCostMilli), sessionPrice: milli(p.rootPriceMilli), multiplier: p.multiplier, packages: p.packages.map(({ hoursFor, ...x }) => x) },
        series,
      };
    });

    /* ---------- users ---------- */
    const USER_COLS = `u.id, u.email, u.name, u.nick, u.logo_hash, u.google_sub IS NOT NULL AS google, u.email_verified verified, u.status,
      u.balance_milli, u.free_left_s, u.flown_s, u.created_at, u.last_seen,
      (SELECT COALESCE(SUM(amount_iqd),0) FROM payments WHERE user_id = u.id AND status = 'paid') paid,
      (SELECT COALESCE(SUM(seconds),0) FROM usage WHERE user_id = u.id) seconds,
      (SELECT COUNT(*) FROM tile_sessions WHERE user_id = u.id) roots,
      (SELECT COALESCE(SUM(cost_milli),0) FROM tile_sessions WHERE user_id = u.id) cost_milli,
      (SELECT SUM(tiles) * 60.0 / SUM(seconds) FROM tile_usage WHERE user_id = u.id AND seconds > 0) tile_avg,
      (SELECT MAX(peak) FROM tile_usage WHERE user_id = u.id) tile_peak`;
    const userOut = (r) => ({
      id: r.id, email: r.email, name: r.name, nick: r.nick, logo: r.logo_hash || null, google: !!r.google, verified: !!r.verified, status: r.status,
      balance: milli(r.balance_milli), freeLeft: r.free_left_s, createdAt: r.created_at, lastSeen: r.last_seen,
      paid: r.paid, hours: r.seconds / 3600, roots: r.roots, googleCost: milli(r.cost_milli),
      speed: speedFor(r.flown_s).max,
      tileAvg: r.tile_avg == null ? null : Math.round(r.tile_avg), tilePeak: r.tile_peak || 0,
    });
    const SORTS = { recent: "u.id DESC", seen: "u.last_seen DESC NULLS LAST", paid: "paid DESC", balance: "u.balance_milli DESC", usage: "seconds DESC", tiles: "tile_avg DESC NULLS LAST" };

    scope.get("/api/admin/users", async (req) => {
      const q = String(req.query.q || "").trim().slice(0, 100);
      const offset = Math.max(0, Number(req.query.offset) || 0);
      const order = SORTS[req.query.sort] || SORTS.recent;
      const where = q ? "WHERE u.email LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR u.nick LIKE ? ESCAPE '\\' OR CAST(u.id AS TEXT) = ?" : "";
      const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
      const args = q ? [like, like, like, q] : [];
      const rows = db.prepare(`SELECT ${USER_COLS} FROM users u ${where} ORDER BY ${order} LIMIT 50 OFFSET ?`).all(...args, offset);
      const total = db.prepare(`SELECT COUNT(*) n FROM users u ${where}`).get(...args).n;
      return { total, users: rows.map(userOut) };
    });

    scope.get("/api/admin/users/:id", async (req, reply) => {
      const id = Number(req.params.id);
      const r = db.prepare(`SELECT ${USER_COLS} FROM users u WHERE u.id = ?`).get(id);
      if (!r) return reply.code(404).send({ error: "not_found" });
      return {
        user: userOut(r),
        // online play: friends, and how many players blocked this one (a sign of trouble)
        social: {
          friends: db.prepare("SELECT COUNT(*) n FROM friends WHERE (a = ? OR b = ?) AND status = 'ok'").get(id, id).n,
          blockedBy: db.prepare("SELECT COUNT(*) n FROM blocks WHERE blocked_id = ?").get(id).n,
        },
        payments: db.prepare("SELECT ref, amount_iqd amount, credit_milli, status, wayl_status, payment_method, commission_iqd commission, created_at, paid_at FROM payments WHERE user_id = ? ORDER BY id DESC LIMIT 100").all(id)
          .map(p => ({ ...p, credit: milli(p.credit_milli), credit_milli: undefined })),
        ledger: db.prepare("SELECT delta_milli, balance_milli, kind, ref, note, created_at FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 100").all(id)
          .map(l => ({ delta: milli(l.delta_milli), balance: milli(l.balance_milli), kind: l.kind, ref: l.ref, note: l.note, createdAt: l.created_at })),
        usage: db.prepare("SELECT day, mode, SUM(seconds) seconds, SUM(charged_milli) charged FROM usage WHERE user_id = ? GROUP BY day, mode ORDER BY day DESC LIMIT 90").all(id)
          .map(u => ({ day: u.day, mode: u.mode, minutes: u.seconds / 60, charged: milli(u.charged) })),
        tiles: db.prepare("SELECT day, tiles, seconds, peak FROM tile_usage WHERE user_id = ? ORDER BY day DESC LIMIT 90").all(id)
          .map(x => ({ day: x.day, tiles: x.tiles, minutes: x.seconds / 60, avg: x.seconds ? Math.round(x.tiles * 60 / x.seconds) : null, peak: x.peak })),
      };
    });

    scope.post("/api/admin/users/:id/credit", async (req, reply) => {
      const id = Number(req.params.id), amount = Number(req.body && req.body.amount);
      const note = String((req.body && req.body.note) || "").slice(0, 200);
      if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1_000_000 || !note) return reply.code(400).send({ error: "bad_request" });
      const bal = db.transaction(() => moveCredit(id, Math.round(amount * 1000), "admin", `admin:${req.admin.id}`, note))();
      if (bal === null) return reply.code(400).send({ error: "insufficient" });
      audit(req, "credit", id, { amount, note });
      return { balance: milli(bal) };
    });

    scope.post("/api/admin/users/:id/status", async (req, reply) => {
      const id = Number(req.params.id), status = req.body && req.body.status;
      if (!["active", "banned"].includes(status)) return reply.code(400).send({ error: "bad_request" });
      db.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, id);
      if (status === "banned") db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
      audit(req, "status", id, { status });
      return { ok: true };
    });

    // remove a player's logo (everyone sees the default one again)
    scope.post("/api/admin/users/:id/logo-clear", async (req) => {
      const id = Number(req.params.id);
      db.prepare("UPDATE users SET logo_hash = NULL WHERE id = ?").run(id);
      if (app.mpLogo) app.mpLogo(id, null);
      audit(req, "logo_clear", id, {});
      return { ok: true };
    });

    scope.post("/api/admin/users/:id/free", async (req, reply) => {
      const id = Number(req.params.id), minutes = Number(req.body && req.body.minutes);
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > 100000) return reply.code(400).send({ error: "bad_request" });
      db.prepare("UPDATE users SET free_left_s = ? WHERE id = ?").run(Math.round(minutes * 60), id);
      audit(req, "free_minutes", id, { minutes });
      return { ok: true };
    });

    /* ---------- payments ---------- */
    scope.get("/api/admin/payments", async (req) => {
      const status = ["paid", "created", "failed"].includes(req.query.status) ? req.query.status : null;
      const offset = Math.max(0, Number(req.query.offset) || 0);
      const rows = db.prepare(`SELECT p.ref, p.user_id, u.email, u.name, p.amount_iqd amount, p.credit_milli, p.status, p.wayl_status,
          p.payment_method, p.commission_iqd commission, p.created_at, p.paid_at
        FROM payments p JOIN users u ON u.id = p.user_id ${status ? "WHERE p.status = ?" : ""} ORDER BY p.id DESC LIMIT 50 OFFSET ?`)
        .all(...(status ? [status, offset] : [offset]));
      return { payments: rows.map(p => ({ ...p, credit: milli(p.credit_milli), credit_milli: undefined })) };
    });

    scope.post("/api/admin/payments/:ref/recheck", async (req) => {
      const p = await reconcile(String(req.params.ref), req.log);
      audit(req, "recheck", req.params.ref, { status: p && p.status });
      return { status: p ? p.status : null, wayl: p ? p.wayl_status : null };
    });

    /* ---------- settings ---------- */
    const NUM_RULES = {
      freeAnonMinutes: [0, 600], freeAccountMinutes: [0, 600], googleRootUsd: [0, 1], usdToIqd: [500, 5000],
      minProfitPct: [0, 1000], pricePerHourIqd: [0, 100000], avgSessionHours: [0.05, 3], rootReuseMinutes: [5, 175],
      dailyRootCap: [0, 10000], anonDevicesPerIpDay: [0, 10000], speedStepHours: [0, 1000],
      tileQuotaPerMin: [1000, 10_000_000], tileQuotaUsePct: [10, 100], tileBudgetMax: [60, 100_000], tileBudgetMin: [0, 10_000],
    };
    scope.get("/api/admin/settings", async () => ({ settings: getSettings(), defaults: DEFAULT_SETTINGS }));
    scope.post("/api/admin/settings", async (req, reply) => {
      const b = req.body || {}, patch = {};
      for (const [k, [lo, hi]] of Object.entries(NUM_RULES)) {
        if (b[k] === undefined) continue;
        const v = Number(b[k]);
        if (!Number.isFinite(v) || v < lo || v > hi) return reply.code(400).send({ error: "bad_value", field: k });
        patch[k] = v;
      }
      if (b.packages !== undefined) {
        if (!Array.isArray(b.packages) || b.packages.length < 1 || b.packages.length > 6) return reply.code(400).send({ error: "bad_value", field: "packages" });
        const pk = [];
        for (const [i, p] of b.packages.entries()) {
          const amount = Number(p.amount), bonusPct = Number(p.bonusPct);
          if (!Number.isInteger(amount) || amount < 1000 || amount > 1_000_000 || !Number.isFinite(bonusPct) || bonusPct < 0 || bonusPct > 100)
            return reply.code(400).send({ error: "bad_value", field: "packages" });
          pk.push({ id: String(p.id || `p${i}`).replace(/[^a-z0-9]/gi, "").slice(0, 12) || `p${i}`, amount, bonusPct });
        }
        patch.packages = pk;
      }
      if (b.speedLevels !== undefined) {
        // top speeds (km/h) one after the other, unlocked every speedStepHours of flying
        const lv = Array.isArray(b.speedLevels) ? b.speedLevels.map(Number) : [];
        if (lv.length < 1 || lv.length > 20 || lv.some((v, i) => !Number.isInteger(v) || v < 200 || v > 5000 || (i > 0 && v < lv[i - 1])))
          return reply.code(400).send({ error: "bad_value", field: "speedLevels" });
        patch.speedLevels = lv;
      }
      const before = getSettings();
      const after = saveSettings(patch);
      audit(req, "settings", null, { before: Object.fromEntries(Object.keys(patch).map(k => [k, before[k]])), after: patch });
      return { settings: after };
    });

    scope.get("/api/admin/audit", async () => ({
      audit: db.prepare("SELECT a.action, a.target, a.detail, a.created_at, ad.username FROM audit a LEFT JOIN admins ad ON ad.id = a.admin_id ORDER BY a.id DESC LIMIT 200").all(),
    }));
  });
}
