import crypto from "node:crypto";
// Game-facing API: who am I, map session, flight heartbeat, public counters.
import { config } from "./config.js";
import { db, getSettings, now, dayOf } from "./db.js";
import { access, pricing, tick, findReusableSession, recordRoot, rootsToday, claimSessionForPaid, speedFor, tickSeconds } from "./billing.js";
import { fetchRoot } from "./google.js";
import { onlineStats } from "./app.js";
import { noteTiles, tileBudget } from "./tiles.js";
import { byDevice } from "./cookies.js";
import { weatherAt } from "./weather.js";
import { ensureNick, setNick } from "./nick.js";
import { searchPlaces, cellPlaces } from "./places.js";
import { searchRadio } from "./radio.js";
import { liveVideo } from "./tv.js";
import { TOURS, BILLBOARDS, getActiveEvents } from "./activities.js";

// ring races: course ids the game uses ("p:<place id>", "d:<YYYY-MM-DD>" = the race of the day)
const COURSE = /^(p:[a-z0-9]{2,16}|d:\d{4}-\d{2}-\d{2})$/;
const RACE_MIN_MS = 15000, RACE_MAX_MS = 3600e3;
function raceBoard(course, userId) {
  const top = db.prepare(`SELECT u.id, COALESCE(u.nick, 'pilot' || u.id) nick, r.ms, r.kind FROM race_times r JOIN users u ON u.id = r.user_id
                          WHERE r.course = ? AND u.status = 'active' ORDER BY r.ms, r.at LIMIT 10`).all(course);
  const total = db.prepare("SELECT COUNT(*) n FROM race_times WHERE course = ?").get(course).n;
  let me = null;
  if (userId) {
    const mine = db.prepare("SELECT ms FROM race_times WHERE course = ? AND user_id = ?").get(course, userId);
    if (mine) me = { ms: mine.ms, rank: db.prepare("SELECT COUNT(*) n FROM race_times WHERE course = ? AND ms < ?").get(course, mine.ms).n + 1 };
  }
  return { course, total, me, top: top.map(r => ({ nick: r.nick, ms: r.ms, kind: r.kind, me: r.id === userId })) };
}

export function publicUser(u) {
  if (!u) return null;
  u = ensureNick(u);
  return {
    id: u.id, email: u.email, name: u.name, nick: u.nick, logo: u.logo_hash || null,
    provider: "google",
    freeLeft: u.free_left_s, balance: u.balance_milli / 1000,
    flown: u.flown_s, speed: speedFor(u.flown_s),     // top speed unlocked by flying time
  };
}

export function publicPricing() {
  const p = pricing(), s = getSettings();
  return {
    freeAnonMinutes: s.freeAnonMinutes, freeAccountMinutes: s.freeAccountMinutes,
    sessionPrice: p.rootPriceMilli / 1000, pricePerHour: p.pricePerHourIqd, sessionHours: 3,
    speedLevels: s.speedLevels, speedStepHours: s.speedStepHours,
    packages: p.packages.map(({ id, amount, bonusPct, credit, hours }) => ({ id, amount, bonusPct, credit, hours: Math.floor(hours * 10) / 10 })),
  };
}

function hoursLeft(a) { return a.hoursLeft === undefined ? undefined : Math.floor(a.hoursLeft * 10) / 10; }
const accessOut = (a) => ({ ...a, hoursLeft: hoursLeft(a) });

// one map request at a time per device, so double clicks do not create two billable sessions
const inFlight = new Map();

async function newSession(req, dev, user) {
  if (rootsToday() >= getSettings().dailyRootCap) {
    req.log.warn("daily Google session cap reached");
    return { code: 503, body: { error: "daily_cap" } };
  }
  let json;
  try { json = await fetchRoot(); }
  catch (e) { req.log.error({ err: e.message }, "google root failed"); return { code: 502, body: { error: "google" } }; }
  // re-read: the balance may have changed while we waited for Google
  const freshUser = user ? db.prepare("SELECT * FROM users WHERE id = ?").get(user.id) : null;
  const freshDev = db.prepare("SELECT * FROM devices WHERE id = ?").get(dev.id);
  const a = access(freshDev, freshUser);
  if (!a.canFly) return { code: 402, body: { error: a.mode, access: accessOut(a) } };
  try {
    const r = recordRoot(dev.id, freshUser ? freshUser.id : null, a.mode, json);
    return { code: 200, body: { json, expiresAt: r.expiresAt, reused: false } };
  } catch (e) {
    if (e.message === "INSUFFICIENT_CREDIT") return { code: 402, body: { error: "need_payment", access: accessOut(access(freshDev, freshUser)) } };
    throw e;
  }
}

export function registerPlayerRoutes(app) {
  app.get("/api/me", async (req) => ({
    user: publicUser(req.user),
    access: accessOut(access(req.device, req.user)),
    pricing: publicPricing(),
    stats: onlineStats(),
    features: { google: config.googleLoginEnabled },
    // friend requests waiting for this player (shown on the landing page)
    requests: req.user ? db.prepare("SELECT COUNT(*) n FROM friends WHERE b = ? AND status = 'pending'").get(req.user.id).n : 0,
  }));

  app.get("/api/weather", { config: { rateLimit: { max: 20, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) return reply.code(400).send({ error: "bad_request" });
    try { return await weatherAt(lat, lng); }
    catch (e) { req.log.warn({ err: e.message }, "weather failed"); return reply.code(502).send({ error: "weather" }); }
  });

  app.post("/api/me/nick", { config: { rateLimit: { max: 20, timeWindow: "1 hour", keyGenerator: byDevice } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "need_account" });
    const r = setNick(req.user.id, req.body && req.body.nick);
    if (r.error) return reply.code(r.error === "nick_taken" ? 409 : r.error === "nick_wait" ? 429 : 400).send({ error: r.error });
    if (app.mpRename) app.mpRename(req.user.id, r.nick);
    return { user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id)) };
  });

  // world places: search by name, and the places of one 1° cell for the names on the map (public, cacheable)
  app.get("/api/geo/search", { config: { rateLimit: { max: 90, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    const q = String(req.query.q || "").trim().slice(0, 60);
    if (!q) return reply.code(400).send({ error: "bad_request" });
    reply.header("Cache-Control", "public, max-age=3600");
    return { q, places: searchPlaces(q) };
  });
  app.get("/api/geo/cell/:x/:y", { config: { rateLimit: { max: 120, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    const x = Number(req.params.x), y = Number(req.params.y);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < -180 || x > 179 || y < -90 || y > 89) return reply.code(400).send({ error: "bad_request" });
    reply.header("Cache-Control", "public, max-age=86400");
    return { places: cellPlaces(x, y) };
  });

  // in-game radio: search the world's stations through our server (https streams only, cached)
  app.get("/api/radio/search", { config: { rateLimit: { max: 30, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    const q = String(req.query.q || "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (q.length < 2) return reply.code(400).send({ error: "bad_request" });
    let stations;
    try { stations = await searchRadio(q); }
    catch (e) { req.log.warn({ err: e.message }, "radio search failed"); return reply.code(502).send({ error: "radio" }); }
    reply.header("Cache-Control", "private, max-age=1800");
    return { q, stations };
  });

  // live TV over Makkah / Madinah: the official channel's current live video (looked up and cached by the server)
  app.get("/api/tv/live", { config: { rateLimit: { max: 30, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    let video;
    try { video = await liveVideo(String(req.query.place || "")); }
    catch (e) { req.log.warn({ err: e.message }, "live TV lookup failed"); return reply.code(502).send({ error: "tv" }); }
    if (video === undefined) return reply.code(400).send({ error: "bad_request" });
    return { video };
  });

  // activities: guided tours and holographic billboards (cacheable)
  app.get("/api/activities", async (_req, reply) => {
    reply.header("Cache-Control", "public, max-age=3600");
    return { tours: TOURS, billboards: BILLBOARDS };
  });

  // national and cultural events
  app.get("/api/events", async () => {
    const t = now();
    return { day: dayOf(t), events: getActiveEvents(t) };
  });

  // ring races: best time per player and course, only from someone who is really flying right now
  app.get("/api/race/top", { config: { rateLimit: { max: 60, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    const course = String(req.query.course || "");
    if (!COURSE.test(course)) return reply.code(400).send({ error: "bad_request" });
    return raceBoard(course, req.user ? req.user.id : null);
  });
  app.post("/api/race/finish", { config: { rateLimit: { max: 12, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "need_account" });
    const b = req.body || {}, course = String(b.course || ""), ms = Number(b.ms);
    if (!COURSE.test(course) || !Number.isInteger(ms) || ms < RACE_MIN_MS || ms > RACE_MAX_MS) return reply.code(400).send({ error: "bad_request" });
    if (course.startsWith("d:")) {
      const t = now();
      if (![dayOf(t), dayOf(t - 3600e3)].includes(course.slice(2))) return reply.code(400).send({ error: "bad_request" });
    }
    if (now() - (req.device.last_tick || 0) > 120e3) return reply.code(409).send({ error: "not_flying" });
    const kind = b.kind === "heli" ? "heli" : "plane";
    const old = db.prepare("SELECT ms FROM race_times WHERE course = ? AND user_id = ?").get(course, req.user.id);
    if (!old) db.prepare("INSERT INTO race_times(course, user_id, ms, kind, at) VALUES (?,?,?,?,?)").run(course, req.user.id, ms, kind, now());
    else if (ms < old.ms) db.prepare("UPDATE race_times SET ms = ?, kind = ?, at = ?, runs = runs + 1 WHERE course = ? AND user_id = ?").run(ms, kind, now(), course, req.user.id);
    else db.prepare("UPDATE race_times SET runs = runs + 1 WHERE course = ? AND user_id = ?").run(course, req.user.id);
    return { ...raceBoard(course, req.user.id), record: !old || ms < old.ms, previous: old ? old.ms : null };
  });

  // the player's logo for everyone else to see on their plane: a small JPEG/PNG (the page sends 128 px),
  // stored once per content hash and served with a long cache; null removes it
  app.post("/api/me/logo", { config: { rateLimit: { max: 12, timeWindow: "1 hour", keyGenerator: byDevice } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "need_account" });
    const image = req.body && req.body.image;
    let hash = null;
    if (image !== null) {
      const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(typeof image === "string" ? image : "");
      if (!m) return reply.code(400).send({ error: "bad_image" });
      const buf = Buffer.from(m[2], "base64");
      const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff, png = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      if (buf.length < 100 || buf.length > 40 * 1024 || !(m[1] === "jpeg" ? jpeg : png)) return reply.code(400).send({ error: "bad_image" });
      hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 32);
      db.prepare("INSERT OR IGNORE INTO logos(hash, mime, data, created_at) VALUES (?,?,?,?)").run(hash, "image/" + m[1], buf, now());
    }
    db.prepare("UPDATE users SET logo_hash = ? WHERE id = ?").run(hash, req.user.id);
    if (app.mpLogo) app.mpLogo(req.user.id, hash);
    return { logo: hash };
  });
  app.get("/api/logo/:hash", async (req, reply) => {
    const hash = String(req.params.hash);
    if (!/^[0-9a-f]{32}$/.test(hash)) return reply.code(404).send();
    const row = db.prepare("SELECT mime, data FROM logos WHERE hash = ?").get(hash);
    if (!row) return reply.code(404).send();
    reply.header("Cache-Control", "public, max-age=31536000, immutable").type(row.mime).send(row.data);
  });

  app.post("/api/ping", async (req) => ({ stats: onlineStats(), access: accessOut(access(req.device, req.user)) }));

  app.post("/api/flight/tick", { config: { rateLimit: { max: 30, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req) => {
    const start = Boolean(req.body && req.body.start);
    const secs = tickSeconds(req.device.last_tick, start);
    const a = tick(req.device.id, req.user ? req.user.id : null, start);
    const user = req.user ? db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id) : null;
    // tile requests sent since the last tick -> this player's share of Google's per-minute limit (and their saved stats)
    if (a.canFly) noteTiles(req.device.id, req.user ? req.user.id : 0, req.body && req.body.tiles, secs);
    return { access: accessOut(a), user: publicUser(user), tiles: { budget: tileBudget() } };
  });

  app.post("/api/tiles/session", { config: { rateLimit: { max: 12, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req, reply) => {
    const dev = req.device, user = req.user;
    const a = access(dev, user);
    if (!a.canFly) return reply.code(402).send({ error: a.mode, access: accessOut(a) });

    const reuse = findReusableSession(dev.id);
    if (reuse) {
      if (a.mode === "paid" && !db.transaction(() => claimSessionForPaid(dev.id, user.id))()) {
        return reply.code(402).send({ error: "need_payment", access: accessOut(access(dev, db.prepare("SELECT * FROM users WHERE id = ?").get(user.id))) });
      }
      return { json: reuse.json, expiresAt: reuse.expiresAt, reused: true, tiles: { budget: tileBudget() } };
    }

    if (!inFlight.has(dev.id)) {
      const job = newSession(req, dev, user).finally(() => inFlight.delete(dev.id));
      inFlight.set(dev.id, job);
    }
    const { code, body } = await inFlight.get(dev.id);
    return reply.code(code).send(code === 200 ? { ...body, tiles: { budget: tileBudget() } } : body);
  });
}
