// Google allows a fixed number of 3D tile requests per minute for the whole project (12,000 unless Google
// raises it), shared by every player at once; above it Google answers 429 and the map stops loading.
// Each page counts the tile requests it really sends and reports them with its flight tick. The server
// turns that into one per-player budget (tiles/min) that the page enforces on itself: the "water level"
// at which the players together stay under tileQuotaUsePct of the quota. Light users (parked, looking at
// ground already loaded) leave their unused share to the heavy ones.
//
// Every report is also kept per player and day (tile_usage) and the busiest minute of all players per day
// (tile_days), so the admin can see how many tiles a player really asks for and when the quota gets tight.
import { db, getSettings, now, dayOf } from "./db.js";

const flyers = new Map();        // device id -> { seen, rate (tiles/min, smoothed), last, win: recent [n, secs] }
const STALE_MS = 30e3;           // a device that has not ticked for this long is no longer flying
let minute = { m: 0, n: 0, flying: 0 }, lastMinute = 0;
let peak = { day: "", n: 0 };
let cache = { at: 0, budget: 0 };
const minuteBuckets = []; // history of last 5 completed minutes: [{ m, n }]
let lastLogTime = 0;

const putUsage = db.prepare(`INSERT INTO tile_usage(day, user_id, tiles, seconds, peak) VALUES (?,?,?,?,?)
  ON CONFLICT(day, user_id) DO UPDATE SET tiles = tiles + excluded.tiles, seconds = seconds + excluded.seconds,
  peak = MAX(peak, excluded.peak)`);
const putDay = db.prepare(`INSERT INTO tile_days(day, peak, peak_at, flying) VALUES (?,?,?,?)
  ON CONFLICT(day) DO UPDATE SET peak = excluded.peak, peak_at = excluded.peak_at, flying = excluded.flying
  WHERE excluded.peak > tile_days.peak`);

function rollMinute(t) {
  const m = Math.floor(t / 60e3);
  if (m === minute.m) return;

  if (minute.m > 0) {
    minuteBuckets.push({ m: minute.m, n: minute.n });
    while (minuteBuckets.length > 5) minuteBuckets.shift();
  }

  lastMinute = m === minute.m + 1 ? minute.n : 0;
  const day = dayOf(t);
  if (peak.day !== day) {             // a restart keeps today's peak
    const row = db.prepare("SELECT peak FROM tile_days WHERE day = ?").get(day);
    peak = { day, n: row ? row.peak : 0 };
  }
  if (lastMinute > peak.n && dayOf(minute.m * 60e3) === day) {
    peak.n = lastMinute;
    putDay.run(day, lastMinute, minute.m * 60e3, minute.flying);
  }
  minute = { m, n: 0, flying: 0 };
}

export function get5mMetrics(t = now()) {
  rollMinute(t);
  const counts = minuteBuckets.map(b => b.n);
  const allCounts = counts.concat(minute.n);
  const peak5m = allCounts.length ? Math.max(...allCounts) : 0;
  const totalTiles5m = minuteBuckets.reduce((sum, b) => sum + b.n, 0) + minute.n;
  const minsCount = Math.max(1, Math.min(5, minuteBuckets.length + ((t % 60e3) / 60e3)));
  const avg5m = Math.round(totalTiles5m / minsCount);
  const currentFraction = Math.max(0.1, (t % 60e3) / 60e3);
  const currentRate = Math.round(minute.n / currentFraction);
  return { avg5m, peak5m, currentRate, currentMinute: minute.n };
}

function prune(t) {
  for (const [id, f] of flyers) if (t - f.seen > STALE_MS) flyers.delete(id);
}

// n = tile requests the page sent since its last report, secs = flying seconds the tick counted for them
export function noteTiles(deviceId, userId, n, secs) {
  const t = now();
  n = Math.max(0, Math.min(50000, Math.round(Number(n) || 0)));
  rollMinute(t);
  minute.n += n;
  minute.flying = Math.max(minute.flying, flyers.size);
  let f = flyers.get(deviceId), busiest = 0;
  if (!f) flyers.set(deviceId, f = { seen: t, rate: null, last: t, win: [] });
  else {
    const gap = Math.min(60, Math.max(2, (t - f.last) / 1000));
    const rate = n * 60 / gap;
    f.rate = f.rate == null ? rate : f.rate * 0.6 + rate * 0.4;
    f.seen = t; f.last = t;
  }
  // the player's last minute of flying: the newest reports that add up to ~60 s
  if (secs > 0) {
    f.win.push([n, secs]);
    let sum = 0, span = 0, i = f.win.length;
    while (i > 0 && span < 60) { sum += f.win[--i][0]; span += f.win[i][1]; }
    f.win.splice(0, i);
    if (span >= 50) busiest = Math.round(sum * 60 / span);
  }
  if (n || secs) putUsage.run(dayOf(t), userId || 0, n, secs || 0, busiest);

  // Live telemetry log in terminal every 15s when active
  if (t - lastLogTime >= 15000 && (n > 0 || minute.n > 0 || flyers.size > 0)) {
    lastLogTime = t;
    const m = get5mMetrics(t);
    console.log(`[Tiles Live] Current: ${m.currentRate}/min | 5m Avg: ${m.avg5m}/min | 5m Peak: ${m.peak5m}/min | Flyers: ${flyers.size} | Budget: ${tileBudget()}`);
  }
}

export function tileBudget() {
  const t = now();
  if (t - cache.at < 2000) return cache.budget;
  prune(t);
  const s = getSettings();
  const total = s.tileQuotaPerMin * s.tileQuotaUsePct / 100;
  // players who just started have no rate yet: count them as heavy users
  const rates = [...flyers.values()].map(f => f.rate == null ? Infinity : f.rate).sort((a, b) => a - b);
  let level = s.tileBudgetMax, left = total;
  for (let i = 0; i < rates.length; i++) {
    const fair = left / (rates.length - i);
    if (rates[i] > fair) { level = fair; break; }
    left -= rates[i];
  }
  const budget = Math.round(Math.max(s.tileBudgetMin, Math.min(s.tileBudgetMax, level)));
  cache = { at: t, budget };
  return budget;
}

export function tileStats() {
  const t = now();
  rollMinute(t);
  prune(t);
  const s = getSettings(), flying = flyers.size;
  const rates = [...flyers.values()].filter(f => f.rate != null).map(f => f.rate);
  const m = get5mMetrics(t);
  return {
    lastMinute, thisMinute: minute.n, peakToday: peak.n, flying,
    avgPerMin5m: m.avg5m, peakPerMin5m: m.peak5m, currentRatePerMin: m.currentRate,
    avgPerPlayer: rates.length ? Math.round(rates.reduce((a, b) => a + b, 0) / rates.length) : 0,
    budget: tileBudget(), quota: s.tileQuotaPerMin, usePct: s.tileQuotaUsePct,
  };
}

// what was saved: per player average (tiles per flying minute) and busiest minute, for today and 30 days
export function tileHistory(today, since) {
  const MIN_S = 120;                   // a player with under 2 minutes of flying says little about the average
  const sum = (from) => {
    const r = db.prepare(`SELECT COALESCE(SUM(tiles),0) tiles, COALESCE(SUM(seconds),0) s, COALESCE(MAX(peak),0) peak,
      COUNT(DISTINCT user_id) players FROM tile_usage WHERE day >= ?`).get(from);
    return { avg: r.s ? Math.round(r.tiles * 60 / r.s) : 0, peak: r.peak, players: r.players, tiles: r.tiles, hours: r.s / 3600 };
  };
  const top = db.prepare(`SELECT t.user_id id, u.name, u.nick, u.email, SUM(t.tiles) tiles, SUM(t.seconds) s, MAX(t.peak) peak
    FROM tile_usage t LEFT JOIN users u ON u.id = t.user_id WHERE t.day >= ? GROUP BY t.user_id HAVING SUM(t.seconds) >= ?
    ORDER BY SUM(t.tiles) * 1.0 / SUM(t.seconds) DESC LIMIT 10`).all(since, MIN_S)
    .map(r => ({ id: r.id, name: r.name, nick: r.nick, email: r.email, avg: Math.round(r.tiles * 60 / r.s), peak: r.peak, hours: r.s / 3600 }));
  const allPeak = db.prepare("SELECT day, peak, flying FROM tile_days ORDER BY peak DESC LIMIT 1").get() || null;
  return { today: sum(today), month: sum(since), top, allPeak };
}
