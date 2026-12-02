// Prices, free minutes, flight-time metering and the credit ledger.
//
// Money model (all amounts the player sees are in IQD):
//   * Google bills one "root request" per map session (valid up to 3 h): rootCost = googleRootUsd × usdToIqd.
//   * The player pays rootPrice = rootCost × (1 + minProfit) × (1 + biggest package bonus), so even the
//     biggest package (which gives the most bonus credit) still leaves at least minProfitPct for the owner.
//   * Optional pricePerHourIqd adds a per-hour charge on top while flying on paid credit.
import { db, getSettings, now, dayOf } from "./db.js";

export function pricing(s = getSettings()) {
  const maxBonus = Math.max(0, ...s.packages.map(p => p.bonusPct)) / 100;
  const rootCostMilli = Math.round(s.googleRootUsd * s.usdToIqd * 1000);
  const multiplier = (1 + s.minProfitPct / 100) * (1 + maxBonus);
  const rootPriceMilli = Math.ceil(rootCostMilli * multiplier);
  const hourMilli = s.pricePerHourIqd * 1000 + rootPriceMilli / Math.max(0.05, s.avgSessionHours);
  const hoursFor = (milli) => milli / hourMilli;
  const packages = s.packages.map(p => {
    const creditMilli = Math.round(p.amount * (1 + p.bonusPct / 100) * 1000);
    return { id: p.id, amount: p.amount, bonusPct: p.bonusPct, credit: creditMilli / 1000, creditMilli, hours: hoursFor(creditMilli) };
  });
  return {
    rootCostMilli, rootPriceMilli, multiplier,
    pricePerHourIqd: s.pricePerHourIqd,
    freeAnonSeconds: s.freeAnonMinutes * 60,
    freeAccountSeconds: s.freeAccountMinutes * 60,
    packages, hoursFor,
  };
}

/* ---------------- what may this visitor do right now? ---------------- */
function activeTileSession(deviceId, s = getSettings()) {
  return db.prepare("SELECT id, mode, user_id, created_at FROM tile_sessions WHERE device_id = ? AND created_at > ? ORDER BY id DESC LIMIT 1")
    .get(deviceId, now() - s.rootReuseMinutes * 60e3);
}

// mode: anon_free | account_free | paid | need_account | need_payment | banned
export function access(device, user) {
  const p = pricing();
  // guest minutes follow the current setting (set to 0 = playing only after sign-in, even for older devices)
  const anonLeft = Math.min(device.anon_free_left_s, p.freeAnonSeconds);
  const base = { anonFreeLeft: anonLeft, freeLeft: user ? user.free_left_s : 0, balance: user ? user.balance_milli / 1000 : 0 };
  if (user && user.status !== "active") return { ...base, mode: "banned", canFly: false };
  if (!user) return { ...base, mode: anonLeft > 0 ? "anon_free" : "need_account", canFly: anonLeft > 0 };
  if (user.free_left_s > 0) return { ...base, mode: "account_free", canFly: true };
  // a map session this player already paid for keeps working until it expires;
  // one opened during free time does not (it is charged when they continue on credit)
  const s = activeTileSession(device.id);
  const paidSession = Boolean(s && s.mode === "paid" && s.user_id === user.id);
  const perHour = p.pricePerHourIqd > 0;
  const canFly = perHour ? user.balance_milli > 0 && (paidSession || user.balance_milli >= p.rootPriceMilli)
                         : paidSession || user.balance_milli >= p.rootPriceMilli;
  return { ...base, mode: canFly ? "paid" : "need_payment", canFly, hoursLeft: p.hoursFor(user.balance_milli) };
}

// When a player goes on paid credit while the device still uses a map session opened during free
// time (or by another account), charge it to them once. Returns false if they cannot afford it.
export function claimSessionForPaid(deviceId, userId) {
  const s = activeTileSession(deviceId);
  if (!s || (s.mode === "paid" && s.user_id === userId)) return true;
  const price = pricing().rootPriceMilli;
  if (moveCredit(userId, -price, "root", `tile:${s.id}`, "continued on credit") === null) return false;
  db.prepare("UPDATE tile_sessions SET mode = 'paid', user_id = ?, charged_milli = charged_milli + ? WHERE id = ?").run(userId, price, s.id);
  return true;
}

/* ---------------- ledger ---------------- */
// Changes a user's credit inside the caller's transaction. Returns the new balance or null if it would go below 0.
export function moveCredit(userId, deltaMilli, kind, ref = null, note = null) {
  const u = db.prepare("SELECT balance_milli FROM users WHERE id = ?").get(userId);
  if (!u) return null;
  const bal = u.balance_milli + deltaMilli;
  if (bal < 0) return null;
  db.prepare("UPDATE users SET balance_milli = ? WHERE id = ?").run(bal, userId);
  db.prepare("INSERT INTO ledger(user_id, delta_milli, balance_milli, kind, ref, note, created_at) VALUES (?,?,?,?,?,?,?)")
    .run(userId, deltaMilli, bal, kind, ref, note, now());
  return bal;
}

function addUsage(deviceId, userId, mode, seconds, chargedMilli) {
  if (seconds <= 0 && chargedMilli <= 0) return;
  db.prepare(`INSERT INTO usage(day, device_id, user_id, mode, seconds, charged_milli) VALUES (?,?,?,?,?,?)
              ON CONFLICT(day, device_id, user_id, mode) DO UPDATE SET seconds = seconds + excluded.seconds,
              charged_milli = charged_milli + excluded.charged_milli`)
    .run(dayOf(now()), deviceId, userId || 0, mode, seconds, chargedMilli);
}

/* ---------------- flight heartbeat ----------------
   The game calls this every 10 s while actually flying. The server measures the time itself
   (capped per call), so a modified client cannot report less time than it used.
   `start` (take-off, resume after pause) only resets the clock after a real gap of 30 s+,
   so sending it all the time does not make flying free. */
const TICK_MAX_S = 12, RESTART_GAP_MS = 30e3;
// seconds of flying a tick counts (also used to turn a player's tile reports into tiles per minute)
export const tickSeconds = (lastTick, start, t = now()) =>
  !lastTick || (start && t - lastTick > RESTART_GAP_MS) ? 0 : Math.min(TICK_MAX_S, Math.max(0, Math.round((t - lastTick) / 1000)));
export const tick = db.transaction((deviceId, userId, start = false) => {
  const device = db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId);
  let user = userId ? db.prepare("SELECT * FROM users WHERE id = ?").get(userId) : null;
  const t = now();
  let elapsed = tickSeconds(device.last_tick, start, t);
  db.prepare("UPDATE devices SET last_tick = ?, last_seen = ? WHERE id = ?").run(t, t, deviceId);

  const a = access(device, user);
  if (!a.canFly || elapsed === 0) return access(device, user);

  if (a.mode === "anon_free") {
    const used = Math.min(elapsed, device.anon_free_left_s);
    db.prepare("UPDATE devices SET anon_free_left_s = anon_free_left_s - ? WHERE id = ?").run(used, deviceId);
    addUsage(deviceId, 0, "anon_free", used, 0);
  } else if (a.mode === "account_free") {
    const used = Math.min(elapsed, user.free_left_s);
    db.prepare("UPDATE users SET free_left_s = free_left_s - ?, flown_s = flown_s + ? WHERE id = ?").run(used, used, user.id);
    addUsage(deviceId, user.id, "account_free", used, 0);
    elapsed -= used;
    user = db.prepare("SELECT * FROM users WHERE id = ?").get(user.id);
  }
  if (user && elapsed > 0 && user.free_left_s === 0 && (a.mode === "paid" || a.mode === "account_free")) {
    if (!claimSessionForPaid(deviceId, user.id)) return access(device, db.prepare("SELECT * FROM users WHERE id = ?").get(user.id));
    user = db.prepare("SELECT * FROM users WHERE id = ?").get(user.id);
    const perHour = getSettings().pricePerHourIqd;
    let charge = 0;
    if (perHour > 0) {
      charge = Math.min(user.balance_milli, Math.round(perHour * 1000 * elapsed / 3600));
      if (charge > 0) db.prepare("UPDATE users SET balance_milli = balance_milli - ? WHERE id = ?").run(charge, user.id);
    }
    addUsage(deviceId, user.id, "paid", elapsed, charge);
    db.prepare("UPDATE users SET flown_s = flown_s + ? WHERE id = ?").run(elapsed, user.id);   // flying time unlocks top speeds
  }
  return access(db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId),
                user ? db.prepare("SELECT * FROM users WHERE id = ?").get(user.id) : null);
});

/* ---------------- top speed ----------------
   Everyone starts at an airliner's speed; every speedStepHours of flying unlocks the next level
   (owner's choice, so the 5000 km/h of the full game is something to work towards). */
export function speedFor(flownS, s = getSettings()) {
  const lv = s.speedLevels, step = s.speedStepHours * 3600;
  const level = step > 0 ? Math.min(lv.length - 1, Math.floor(Math.max(0, flownS) / step)) : lv.length - 1;
  const next = level + 1 < lv.length ? { kmh: lv[level + 1], in: Math.max(0, (level + 1) * step - flownS) } : null;
  return { max: lv[level], level, levels: lv.length, next };
}

/* ---------------- Google map sessions ---------------- */
export function findReusableSession(deviceId) {
  const s = getSettings();
  const row = db.prepare("SELECT id, json, created_at FROM tile_sessions WHERE device_id = ? AND created_at > ? ORDER BY id DESC LIMIT 1")
    .get(deviceId, now() - s.rootReuseMinutes * 60e3);
  return row ? { ...row, expiresAt: row.created_at + s.rootReuseMinutes * 60e3 } : null;
}

export function rootsToday() {
  const start = Date.parse(dayOf(now()) + "T00:00:00+03:00");
  return db.prepare("SELECT COUNT(*) n FROM tile_sessions WHERE created_at >= ?").get(start).n;
}

// Records a new billable root and charges the player when they are on paid credit.
// Returns null when a paid player cannot afford it (nothing is written then).
export const recordRoot = db.transaction((deviceId, userId, mode, json) => {
  const p = pricing();
  let charged = 0;
  const t = now();
  const info = db.prepare("INSERT INTO tile_sessions(device_id, user_id, mode, json, cost_milli, charged_milli, created_at) VALUES (?,?,?,?,?,?,?)")
    .run(deviceId, userId || null, mode, json, p.rootCostMilli, 0, t);
  if (mode === "paid") {
    const bal = moveCredit(userId, -p.rootPriceMilli, "root", `tile:${info.lastInsertRowid}`, null);
    if (bal === null) throw new Error("INSUFFICIENT_CREDIT");
    charged = p.rootPriceMilli;
    db.prepare("UPDATE tile_sessions SET charged_milli = ? WHERE id = ?").run(charged, info.lastInsertRowid);
  }
  return { id: info.lastInsertRowid, created_at: t, expiresAt: t + getSettings().rootReuseMinutes * 60e3 };
});

/* ---------------- account free minutes ---------------- */
// Each device can give the sign-up bonus to one account only, so new accounts on the same phone do not reset it.
export function grantAccountBonus(userId, deviceId) {
  const d = db.prepare("SELECT bonus_user_id FROM devices WHERE id = ?").get(deviceId);
  if (!d || d.bonus_user_id) return false;
  const u = db.prepare("SELECT free_left_s, created_at FROM users WHERE id = ?").get(userId);
  const already = db.prepare("SELECT 1 FROM devices WHERE bonus_user_id = ?").get(userId);
  if (!u || already) return false;
  db.prepare("UPDATE users SET free_left_s = ? WHERE id = ?").run(pricing().freeAccountSeconds, userId);
  db.prepare("UPDATE devices SET bonus_user_id = ? WHERE id = ?").run(userId, deviceId);
  return true;
}
