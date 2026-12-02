// Accounts: "Sign in with Google" is the only way in (owner's decision: no passwords, no email codes).
import { config } from "./config.js";
import { db, now } from "./db.js";
import { sha256 } from "./security.js";
import { grantAccountBonus } from "./billing.js";
import { googleAuthStart, googleAuthFinish } from "./google.js";
import { startSession } from "./app.js";
import { COOKIE, cookieOpts, byDevice } from "./cookies.js";
import { finishDesktopLogin, failDesktopLogin } from "./desktop.js";

const strict = { rateLimit: { max: 20, timeWindow: "10 minutes", keyGenerator: byDevice } };

export function registerAuthRoutes(app) {
  app.post("/api/auth/logout", async (req, reply) => {
    const raw = req.cookies[COOKIE.session];
    if (raw) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(raw));
    reply.clearCookie(COOKIE.session, { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/google/start", { config: strict }, async (req, reply) => {
    if (!config.googleLoginEnabled) return reply.code(404).send({ error: "disabled" });
    const { url, cookie } = googleAuthStart();
    reply.setCookie(COOKIE.oauth, cookie, cookieOpts(600));
    return reply.redirect(url);
  });

  app.get("/api/auth/google/callback", { config: strict }, async (req, reply) => {
    const back = (r) => {
      reply.clearCookie(COOKIE.oauth, { path: "/" });
      // a sign-in started by the desktop app goes back to the app (desktop.js)
      const toApp = r === "ok" ? finishDesktopLogin(req, reply, u.id) : failDesktopLogin(req, reply);
      return reply.redirect(toApp || `/?login=${r}`);
    };
    let g;
    try { g = await googleAuthFinish(req.query || {}, req.cookies[COOKIE.oauth]); }
    catch (e) { req.log.warn({ err: e.message }, "google login failed"); return back("fail"); }

    let u = db.prepare("SELECT * FROM users WHERE google_sub = ?").get(g.sub);
    db.transaction(() => {
      if (!u) {
        const info = db.prepare("INSERT INTO users(email, name, google_sub, email_verified, created_at) VALUES (?,?,?,?,?)")
          .run(g.emailVerified ? g.email : null, g.name, g.sub, g.emailVerified ? 1 : 0, now());
        u = db.prepare("SELECT * FROM users WHERE id = ?").get(info.lastInsertRowid);
      } else if (g.name && g.name !== u.name) {
        db.prepare("UPDATE users SET name = ? WHERE id = ?").run(g.name, u.id);
      }
      grantAccountBonus(u.id, req.device.id);
    })();
    if (u.status !== "active") return back("banned");
    startSession(reply, req, u.id, req.device.id);
    return back("ok");
  });

  // Development stand-in for Google's account picker (DEV_MOCK_GOOGLE=1, never in production).
  if (config.mock.google) {
    app.get("/dev/google", async (req, reply) => {
      const state = String(req.query.state || "").replace(/[^A-Za-z0-9_-]/g, "");
      reply.type("text/html; charset=utf-8").send(`<!doctype html><meta charset="utf-8"><title>Mock Google</title>
        <body style="font-family:sans-serif;padding:40px"><h1>Mock Google sign-in</h1>
        <form method="get" action="/api/auth/google/callback"><input type="hidden" name="state" value="${state}">
        <p><label>Email <input id="email" name="email" value="tester@gmail.com"></label></p>
        <p><label>Name <input id="name" name="name" value="Tester"></label></p>
        <button id="go" name="code" value="mock">Continue</button></form></body>`);
    });
  }
}
