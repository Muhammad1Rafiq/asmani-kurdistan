// Multiplayer: every signed-in player in the air sends its position a few times a second over a
// WebSocket; the server forwards the nearest players this one may see, 10 times a second, and only the
// states that are new since the last batch (each carries the sender's own clock, so the receiver can space
// the samples exactly and play them back smoothly). Nobody sees everybody any more: each player picks a
// mode, and two players see each other only when both modes allow it (it always works both ways):
//   solo     nobody (and nobody sees them)
//   friends  their friends (mutual, see social.js), if those are not alone or in a room
//   room     only the players with the same private room code (a link they share)
//   public   everyone else in public mode, plus their friends
// A block hides two players from each other in every mode. A collision report is only passed on when the
// server's own copies of both planes really are that close. Players can also send short ready-made chat
// lines (emotes) to the planes around them, and ask for the list of everyone they can see ("fly to a friend").
import websocket from "@fastify/websocket";
import crypto from "node:crypto";
import { config } from "./config.js";
import { ensureNick } from "./nick.js";
import { friendIds, blockIds } from "./social.js";

const conns = new Map();            // id -> conn
const byUser = new Map();           // user id -> Set(conn)
const HEX = /^#[0-9a-f]{6}$/i;
const SEND_MS = 100, STALE_MS = 6000, NEAR_DEG = 2.0, MAX_PEERS = 40, MAX_CONNS = 800;
const EMOTES = 12, SAY_MS = 1500, LIST_MS = 2000, LIST_MAX = 100;
const MODES = new Set(["solo", "friends", "room", "public"]);
// room codes: 6 letters/digits without look-alikes (no I, O, 0, 1); ~1 billion codes, and a player can
// switch rooms at most every 2 s, so guessing someone's room is hopeless
const ROOM = /^[A-HJ-NP-Z2-9]{6}$/, ROOM_MS = 2000, ROOM_MAX = 100;
const SLOW_SOCKET = 256 * 1024;     // bytes queued: skip a batch for a player on a slow link instead of piling up
const num = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const r1 = (v) => Math.round(v * 10) / 10;
// the text a player paints on their plane: at most 24 characters, no control or direction-override marks
const planeText = (t) => typeof t === "string" ? t.normalize("NFKC").replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 24) : "";

function metres(a, b) {
  const dy = (a.y - b.y) * 110540, dx = (a.x - b.x) * 111320 * Math.cos(a.y * Math.PI / 180), dz = a.z - b.z;
  return Math.hypot(dx, dy, dz);
}
const live = (c, t) => c.st && t - c.st.at < STALE_MS;
const shown = (c, t) => live(c, t) && c.mode !== "solo" && !c.st.cr;
// may a and b see each other? (symmetric)
function sees(a, b) {
  if (a.mode === "solo" || b.mode === "solo") return false;
  if (a.blocks.has(b.userId) || b.blocks.has(a.userId)) return false;
  if (a.mode === "room" || b.mode === "room") return a.room !== "" && a.room === b.room;
  return a.userId === b.userId || a.friends.has(b.userId) || (a.mode === "public" && b.mode === "public");
}
function social(c) { c.friends = new Set(friendIds(c.userId)); c.blocks = new Set(blockIds(c.userId)); }
const roomSize = (room) => { let n = 0; for (const c of conns.values()) if (c.room === room) n++; return n; };
export function mpCount() { const t = Date.now(); let n = 0; for (const c of conns.values()) if (live(c, t)) n++; return n; }

// visible players in 2°×2° cells, so finding the ones near a player does not look at everyone
function buildGrid(t) {
  const grid = new Map();
  for (const c of conns.values()) {
    if (!shown(c, t)) continue;
    const k = `${Math.floor(c.st.x / NEAR_DEG)},${Math.floor(c.st.y / NEAR_DEG)}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(c);
  }
  return grid;
}
function nearOf(c, grid) {
  const me = c.st, gx = Math.floor(me.x / NEAR_DEG), gy = Math.floor(me.y / NEAR_DEG), out = [];
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    for (const o of grid.get(`${gx + i},${gy + j}`) || []) {
      if (o !== c && Math.abs(o.st.y - me.y) < NEAR_DEG && Math.abs(o.st.x - me.x) < NEAR_DEG * 1.3 && sees(c, o)) out.push(o);
    }
  }
  if (out.length <= MAX_PEERS) return out;
  return out.map(o => [metres(o.st, me), o]).sort((a, b) => a[0] - b[0]).slice(0, MAX_PEERS).map(e => e[1]);
}
const send = (c, obj) => { try { if (c.socket.readyState === 1) c.socket.send(JSON.stringify(obj)); } catch {} };

export async function registerMultiplayer(app) {
  await app.register(websocket, { options: { maxPayload: 2048 } });

  app.get("/api/mp", { websocket: true }, (socket, req) => {
    // same-origin only (browsers always send Origin on WebSocket requests), signed-in players only
    if (req.headers.origin !== config.origin) { socket.close(1008, "origin"); return; }
    if (!req.user || req.user.status !== "active") { socket.close(4001, "auth"); return; }
    if (conns.size >= MAX_CONNS) { socket.close(1013, "full"); return; }
    const user = ensureNick(req.user);
    const mine = byUser.get(user.id) || new Set();
    if (mine.size >= 2) { const oldest = mine.values().next().value; oldest.socket.close(4002, "replaced"); }
    // alone until the page says otherwise (it sends its mode right after connecting)
    const c = {
      id: crypto.randomBytes(6).toString("base64url"), socket, userId: user.id, nick: user.nick,
      mode: "solo", room: "", roomAt: 0, friends: new Set(), blocks: new Set(),
      color: "#ffffff", smoke: "#ffffff", kind: "plane", pv: 1, logo: user.logo_hash || "", text: "",
      st: null, seq: 0, sentSt: new Map(), sentPf: new Map(), near: new Set(), tokens: 30, last: Date.now(), hitAt: 0, sayAt: 0, listAt: 0, nSent: -1, beat: 0,
    };
    social(c);
    conns.set(c.id, c); mine.add(c); byUser.set(user.id, mine);
    send(c, { t: "hi", id: c.id, nick: c.nick });

    socket.on("message", (raw) => {
      // token bucket: ~15 messages a second is plenty (we send 6)
      const t = Date.now();
      c.tokens = Math.min(30, c.tokens + (t - c.last) * 0.015); c.last = t;
      if ((c.tokens -= 1) < 0) return;
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (!m || typeof m !== "object") return;
      if (m.t === "st") {
        const x = num(m.x, -180, 180), y = num(m.y, -85, 85), z = num(m.z, -500, 15000);
        if (x === null || y === null || z === null) return;
        // the sender's clock (ms); without it, our receive time stands in
        const ts = num(m.ts, 0, 1e12);
        if (ts !== null && c.st && c.st.ts !== null && ts <= c.st.ts) return;      // old or repeated
        c.st = {
          at: t, ts, x, y, z, h: num(m.h, -360, 720) ?? 0, p: num(m.p, -90, 90) ?? 0, r: num(m.r, -180, 180) ?? 0,
          v: num(m.v, -100, 1500) ?? 0, g: m.g ? 1 : 0, s: m.s ? 1 : 0, cr: m.cr ? 1 : 0,
        };
        c.seq++;
      } else if (m.t === "me") {
        const color = HEX.test(m.c) ? m.c.toLowerCase() : c.color, smoke = HEX.test(m.sc) ? m.sc.toLowerCase() : c.smoke;
        const kind = m.k === "heli" ? "heli" : "plane", text = planeText(m.tx);
        if (color !== c.color || smoke !== c.smoke || kind !== c.kind || text !== c.text) { c.color = color; c.smoke = smoke; c.kind = kind; c.text = text; c.pv++; }
        // the mode (a page from before the modes only says vis: true = public, false = alone)
        let mode = MODES.has(m.m) ? m.m : m.m === undefined ? (m.vis === false ? "solo" : "public") : c.mode;
        let room = mode === "room" && typeof m.room === "string" ? m.room.toUpperCase() : "";
        if (mode === "room" && !ROOM.test(room)) { mode = "solo"; room = ""; }          // a bad code hides rather than shows
        if (room && room !== c.room) {
          if (t - c.roomAt < ROOM_MS) { mode = c.mode; room = c.room; }
          else if (roomSize(room) >= ROOM_MAX) { send(c, { t: "room", full: true }); mode = c.mode; room = c.room; }
          else c.roomAt = t;
        }
        c.mode = mode; c.room = room;
      } else if (m.t === "hit" && typeof m.id === "string") {
        const o = conns.get(m.id);
        if (!o || !sees(c, o) || !o.st || !c.st || t - c.hitAt < 3000) return;
        if (t - o.st.at > 1500 || t - c.st.at > 1500 || metres(o.st, c.st) > 120) return;   // generous for lag, but never far apart
        c.hitAt = t;
        send(o, { t: "hit", by: c.id });
      } else if (m.t === "say") {
        // ready-made lines only (the page has the texts), to the players who can see this one
        const k = num(m.k, 0, EMOTES - 1);
        if (k === null || !Number.isInteger(k) || !shown(c, t) || t - c.sayAt < SAY_MS) return;
        c.sayAt = t;
        for (const o of conns.values()) if (o !== c && o.near.has(c.id) && sees(c, o)) send(o, { t: "say", id: c.id, k });
      } else if (m.t === "list") {
        // everyone flying that this player may see, for "fly to a friend" (friends first); alone = nobody
        if (t - c.listAt < LIST_MS) return;
        c.listAt = t;
        const p = [];
        for (const o of conns.values()) {
          if (o === c || !shown(o, t) || !sees(c, o)) continue;
          const s = o.st, fr = c.friends.has(o.userId) ? 1 : 0;
          p.push([o.id, o.nick, +s.x.toFixed(5), +s.y.toFixed(5), r1(s.z), r1(s.h), r1(s.v), o.kind, o.color, fr]);
        }
        p.sort((a, b) => b[9] - a[9]);
        send(c, { t: "list", p: p.slice(0, LIST_MAX) });
      }
    });
    socket.on("close", () => {
      conns.delete(c.id);
      const s = byUser.get(c.userId); if (s) { s.delete(c); if (!s.size) byUser.delete(c.userId); }
    });
    socket.on("error", () => {});
  });

  // nickname changes reach open connections at once
  app.decorate("mpRename", (userId, nick) => { for (const c of byUser.get(userId) || []) { c.nick = nick; c.pv++; } });
  app.decorate("mpLogo", (userId, hash) => { for (const c of byUser.get(userId) || []) { c.logo = hash || ""; c.pv++; } });
  // friends and blocks changed: the next batch already follows the new lists
  app.decorate("mpSocial", (userIds) => { for (const id of userIds) for (const c of byUser.get(id) || []) social(c); });
  app.decorate("mpNotify", (userId, msg) => { for (const c of byUser.get(userId) || []) send(c, msg); });
  // the account behind a plane this player can see right now (to ask them to be friends, or to block them)
  app.decorate("mpPeerUser", (userId, peerId) => {
    const o = conns.get(peerId);
    if (!o || o.userId === userId) return null;
    for (const c of byUser.get(userId) || []) if (sees(c, o)) return o.userId;
    return null;
  });
  // which of these friends are in the air where friends can see them
  app.decorate("mpFlying", (userIds) => {
    const want = new Set(userIds), out = new Set(), t = Date.now();
    for (const c of conns.values()) if (want.has(c.userId) && live(c, t) && (c.mode === "friends" || c.mode === "public")) out.add(c.userId);
    return out;
  });

  const timer = setInterval(() => {
    const t = Date.now();
    let n = 0; for (const c of conns.values()) if (live(c, t)) n++;
    const grid = buildGrid(t), rooms = new Map();
    for (const c of conns.values()) if (c.room) rooms.set(c.room, (rooms.get(c.room) || 0) + 1);
    for (const c of conns.values()) {
      if (c.socket.readyState !== 1) continue;
      if (c.socket.bufferedAmount > SLOW_SOCKET) continue;
      // alone or not flying: nobody (and whoever was shown before is taken away)
      const near = c.mode !== "solo" && c.st && t - c.st.at < STALE_MS ? nearOf(c, grid) : [];
      const now = new Set(), p = [], pf = [], gone = [];
      for (const o of near) {
        now.add(o.id);
        const s = o.st;
        if (c.sentSt.get(o.id) !== o.seq) {
          c.sentSt.set(o.id, o.seq);
          // ts: the sender's clock; age: how old the state already is here (for senders without a clock)
          p.push([o.id, +s.x.toFixed(6), +s.y.toFixed(6), r1(s.z), r1(s.h), r1(s.p), r1(s.r), r1(s.v), s.g, s.s, s.ts ?? -1, t - s.at]);
        }
        if (c.sentPf.get(o.id) !== o.pv) { c.sentPf.set(o.id, o.pv); pf.push([o.id, o.nick, o.color, o.smoke, o.kind, o.logo, o.text]); }
      }
      // whoever left this player's view is dropped at once (and sent in full if they come back)
      for (const id of c.near) if (!now.has(id)) { gone.push(id); c.sentSt.delete(id); c.sentPf.delete(id); }
      c.near = now;
      // nothing new: stay quiet, but tell the counts at least once a second
      const rn = c.room ? rooms.get(c.room) || 0 : 0;
      if (!p.length && !pf.length && !gone.length && n === c.nSent && rn === c.rnSent && t - c.beat < 1000) continue;
      c.nSent = n; c.rnSent = rn; c.beat = t;
      const msg = { t: "w", n, p };
      if (c.room) msg.rn = rn;
      if (pf.length) msg.pf = pf;
      if (gone.length) msg.x = gone;
      send(c, msg);
    }
  }, SEND_MS);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));
}
