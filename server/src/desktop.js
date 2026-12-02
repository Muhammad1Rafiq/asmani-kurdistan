// Sign-in for the Windows desktop app (Unreal, desktop/): "Sign in with Google" in the system browser,
// then back to the app through a loopback redirect (RFC 8252 + PKCE).
//   1. the app makes a verifier, listens on 127.0.0.1:<port> and opens
//      /api/auth/desktop/start?c=<base64url sha256(verifier)>&p=<port> in the browser
//   2. the browser goes through the normal Google sign-in; the callback (routes-auth.js) sees our cookie
//      and sends the browser to http://127.0.0.1:<port>/asman/done?code=<one-time code>
//   3. the app posts { code, verifier } to /api/auth/desktop/token and gets a session token for its Cookie header
// Somebody who tricks a player into opening their start link gets nothing: the code only ever goes to the
// player's own 127.0.0.1, and it is useless without the verifier that stayed inside the attacker's app.
import crypto from "node:crypto";
import { db } from "./db.js";
import { randomToken } from "./security.js";
import { issueSession } from "./app.js";
import { COOKIE, cookieOpts, byDevice } from "./cookies.js";

const TTL = 10 * 60e3, MAX_PENDING = 5000;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
// the ports the app may listen on (desktop/Source/AsmaniKurdistan/Net/AsmaniBackend.cpp)
export const DESKTOP_PORTS = [47615, 47616, 47617, 47618, 47619];

// in memory on purpose: a restart only means the player clicks "sign in" again
const byState = new Map();   // state (our cookie) -> { challenge, port, exp, code?, userId? }
const byCode = new Map();    // one-time code -> the same entry

function sweep() {
  const t = Date.now();
  for (const [k, e] of byState) if (e.exp < t) { byState.delete(k); if (e.code) byCode.delete(e.code); }
}

export function registerDesktopRoutes(app) {
  const strict = { rateLimit: { max: 20, timeWindow: "10 minutes", keyGenerator: byDevice } };

  app.get("/api/auth/desktop/start", { config: strict }, async (req, reply) => {
    const c = String(req.query.c || ""), p = Number(req.query.p);
    if (!CHALLENGE.test(c) || !DESKTOP_PORTS.includes(p)) return reply.code(400).send({ error: "bad_request" });
    sweep();
    if (byState.size >= MAX_PENDING) return reply.code(503).send({ error: "busy" });
    const state = randomToken(24);
    byState.set(state, { challenge: c, port: p, exp: Date.now() + TTL });
    reply.setCookie(COOKIE.desktop, state, cookieOpts(600));
    return reply.redirect("/api/auth/google/start");
  });

  app.post("/api/auth/desktop/token", { config: strict }, async (req, reply) => {
    const b = req.body || {}, code = String(b.code || ""), verifier = String(b.verifier || "");
    const e = byCode.get(code);
    if (!e || e.exp < Date.now() || verifier.length < 43 || verifier.length > 128) return reply.code(400).send({ error: "bad_code" });
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    // one try per code: a wrong verifier burns it
    byCode.delete(code);
    for (const [k, v] of byState) if (v === e) byState.delete(k);
    if (challenge !== e.challenge) return reply.code(400).send({ error: "bad_code" });
    const u = db.prepare("SELECT * FROM users WHERE id = ?").get(e.userId);
    if (!u || u.status !== "active") return reply.code(403).send({ error: "banned" });
    return { cookie: COOKIE.session, token: issueSession(req, u.id, req.device.id) };
  });
}

// Called by the Google callback after a successful sign-in. Returns where to send the browser when this
// sign-in was started by the desktop app, else null (the normal web sign-in).
export function finishDesktopLogin(req, reply, userId) {
  const state = req.cookies[COOKIE.desktop];
  if (!state) return null;
  reply.clearCookie(COOKIE.desktop, { path: "/" });
  const e = byState.get(state);
  if (!e || e.exp < Date.now() || e.code) return null;
  e.code = randomToken(32);
  e.userId = userId;
  byCode.set(e.code, e);
  return `http://127.0.0.1:${e.port}/asman/done?code=${encodeURIComponent(e.code)}`;
}

// failed or cancelled Google sign-in: tell the app so it stops waiting
export function failDesktopLogin(req, reply) {
  const state = req.cookies[COOKIE.desktop];
  if (!state) return null;
  reply.clearCookie(COOKIE.desktop, { path: "/" });
  const e = byState.get(state);
  if (!e) return null;
  byState.delete(state);
  return `http://127.0.0.1:${e.port}/asman/done?error=fail`;
}
