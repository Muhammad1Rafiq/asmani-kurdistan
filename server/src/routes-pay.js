// Buying credit through Wayl.
import crypto from "node:crypto";
import { config } from "./config.js";
import { db, now } from "./db.js";
import { randomToken } from "./security.js";
import { pricing, moveCredit } from "./billing.js";
import { createLink, getLink, verifySignature, isPaidStatus, isFailedStatus, mock } from "./wayl.js";
import { publicUser } from "./routes-player.js";
import { byDevice } from "./cookies.js";

// Credits a payment exactly once. Safe to call from the webhook, the return page and the background check at the same time.
const markPaid = db.transaction((ref, info) => {
  const p = db.prepare("SELECT * FROM payments WHERE ref = ?").get(ref);
  if (!p || p.status === "paid") return false;
  const r = db.prepare("UPDATE payments SET status = 'paid', paid_at = ?, wayl_status = ?, payment_method = ?, commission_iqd = ?, checked_at = ? WHERE ref = ? AND status != 'paid'")
    .run(now(), info.status, info.paymentMethod, Math.round(info.commission || 0), now(), ref);
  if (r.changes !== 1) return false;
  moveCredit(p.user_id, p.credit_milli, "purchase", ref, `${p.amount_iqd} IQD`);
  return true;
});

// Asks Wayl for the real status of a link and updates our record.
export async function reconcile(ref, log) {
  const p = db.prepare("SELECT * FROM payments WHERE ref = ?").get(ref);
  if (!p || p.status === "paid") return p;
  let info;
  try { info = await getLink(ref); }
  catch (e) { if (log) log.warn({ err: e.message, ref }, "wayl status check failed"); db.prepare("UPDATE payments SET checked_at = ? WHERE ref = ?").run(now(), ref); return p; }
  if (isPaidStatus(info.status)) {
    if (Number(info.total) !== p.amount_iqd) {
      if (log) log.error({ ref, total: info.total, expected: p.amount_iqd }, "wayl amount mismatch, not credited");
      db.prepare("UPDATE payments SET wayl_status = ?, checked_at = ? WHERE ref = ?").run(`AMOUNT_MISMATCH:${info.total}`, now(), ref);
    } else {
      markPaid(ref, info);
    }
  } else {
    db.prepare("UPDATE payments SET wayl_status = ?, status = CASE WHEN ? THEN 'failed' ELSE status END, checked_at = ? WHERE ref = ? AND status != 'paid'")
      .run(info.status, isFailedStatus(info.status) ? 1 : 0, now(), ref);
  }
  return db.prepare("SELECT * FROM payments WHERE ref = ?").get(ref);
}

const paymentOut = (p) => ({ ref: p.ref, amount: p.amount_iqd, credit: p.credit_milli / 1000, status: p.status, createdAt: p.created_at, paidAt: p.paid_at });

export function registerPayRoutes(app) {
  app.post("/api/pay/create", { config: { rateLimit: { max: 10, timeWindow: "1 hour", keyGenerator: byDevice } } }, async (req, reply) => {
    const u = req.user;
    if (!u) return reply.code(401).send({ error: "login" });
    if (u.status !== "active") return reply.code(403).send({ error: "banned" });
    const pkg = pricing().packages.find(p => p.id === String(req.body && req.body.packageId));
    if (!pkg) return reply.code(400).send({ error: "bad_package" });
    const open = db.prepare("SELECT COUNT(*) n FROM payments WHERE user_id = ? AND status = 'created' AND created_at > ?").get(u.id, now() - 3600e3).n;
    if (open >= 6) return reply.code(429).send({ error: "too_many" });

    const ref = `AK${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(5).toString("hex").toUpperCase()}`;
    const webhookSecret = randomToken(32);
    db.prepare("INSERT INTO payments(ref, user_id, package_id, amount_iqd, credit_milli, webhook_secret, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(ref, u.id, pkg.id, pkg.amount, pkg.creditMilli, webhookSecret, now());
    try {
      const link = await createLink({ ref, amount: pkg.amount, webhookSecret, label: `Asmani Kurdistan flight credit ${pkg.amount.toLocaleString("en-US")} IQD` });
      db.prepare("UPDATE payments SET wayl_id = ?, wayl_url = ?, wayl_status = ? WHERE ref = ?").run(link.id, link.url, link.status || "Created", ref);
      return { ref, url: link.url };
    } catch (e) {
      req.log.error({ err: e.message, ref }, "wayl create failed");
      db.prepare("UPDATE payments SET status = 'failed', wayl_status = 'CREATE_FAILED' WHERE ref = ?").run(ref);
      return reply.code(502).send({ error: "wayl" });
    }
  });

  app.get("/api/pay/status/:ref", { config: { rateLimit: { max: 40, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "login" });
    let p = db.prepare("SELECT * FROM payments WHERE ref = ? AND user_id = ?").get(String(req.params.ref), req.user.id);
    if (!p) return reply.code(404).send({ error: "not_found" });
    if (p.status === "created" && (!p.checked_at || now() - p.checked_at > 4000)) p = await reconcile(p.ref, req.log);
    return { payment: paymentOut(p), user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id)) };
  });

  app.get("/api/pay/history", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "login" });
    const rows = db.prepare("SELECT * FROM payments WHERE user_id = ? AND status != 'failed' ORDER BY id DESC LIMIT 30").all(req.user.id);
    return { payments: rows.map(paymentOut) };
  });

  // Wayl → us. The signature is checked against the raw bytes before anything else.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 64 * 1024 }, (req, body, done) => done(null, body));
    scope.post("/api/pay/webhook", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      let ref = null;
      try { ref = String(JSON.parse(raw.toString("utf8")).referenceId || ""); } catch {}
      const p = ref ? db.prepare("SELECT ref, webhook_secret FROM payments WHERE ref = ?").get(ref) : null;
      if (!p || !verifySignature(raw, req.headers["x-wayl-signature-256"], p.webhook_secret)) {
        req.log.warn({ ref }, "rejected webhook");
        return reply.code(401).send({ error: "signature" });
      }
      await reconcile(ref, req.log);    // never trust the body for the amount or status: ask Wayl
      return { ok: true };
    });
  });

  // Development checkout page (DEV_MOCK_WAYL=1 only).
  if (config.mock.wayl) {
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (req, body, done) => done(null, {}));
    app.get("/dev/wayl/:ref", async (req, reply) => {
      const ref = String(req.params.ref).replace(/[^A-Za-z0-9]/g, "");
      reply.type("text/html; charset=utf-8").send(`<!doctype html><meta charset="utf-8"><title>Mock Wayl</title>
        <body style="font-family:sans-serif;padding:40px"><h1>Mock Wayl checkout</h1><p>${ref}</p>
        <form method="post" action="/dev/wayl/${ref}/pay"><button id="pay">Pay</button></form>
        <form method="post" action="/dev/wayl/${ref}/cancel"><button id="cancel">Cancel</button></form></body>`);
    });
    app.post("/dev/wayl/:ref/:what", async (req, reply) => {
      const ref = String(req.params.ref).replace(/[^A-Za-z0-9]/g, "");
      await mock.pay(ref, req.params.what === "pay");
      return reply.redirect(`/?pay=${ref}`);
    });
  }
}
