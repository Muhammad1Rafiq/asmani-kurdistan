// End-to-end API test against a real server process with the dev mocks (no Google, Wayl or SMTP needed).
//   cd server && npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";

const PORT = 3999, ORIGIN = `http://localhost:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asman-test-"));
const DB = path.join(dir, "t.db");
const ENV = { ...process.env, NODE_ENV: "development", PUBLIC_ORIGIN: ORIGIN, PORT: String(PORT), DB_PATH: DB,
  DEV_MOCK_GOOGLE: "1", DEV_MOCK_WAYL: "1", DEV_MOCK_MAIL: "1", DEV_MOCK_MEDIA: "1", APP_SECRET: "test-secret-test-secret-test-secret-123" };
let srv, logs = "";

before(async () => {
  srv = spawn(process.execPath, ["src/index.js"], { env: ENV, cwd: path.resolve(import.meta.dirname, "..") });
  srv.stdout.on("data", d => logs += d); srv.stderr.on("data", d => logs += d);
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${ORIGIN}/healthz`)).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("server did not start\n" + logs);
});
after(() => { srv.kill(); });

// a tiny cookie-keeping client
function client() {
  const jar = new Map();
  const req = async (method, url, body, headers = {}) => {
    const h = { Origin: ORIGIN, ...headers };
    if (body !== undefined) h["Content-Type"] = "application/json";
    h.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(ORIGIN + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";"); const i = kv.indexOf("=");
      const v = kv.slice(i + 1);
      if (v) jar.set(kv.slice(0, i), v); else jar.delete(kv.slice(0, i));
    }
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return { get: (u) => req("GET", u), post: (u, b = {}, h) => req("POST", u, b, h), jar };
}
const db = () => new Database(DB);
const rewindTick = (sec) => { const d = db(); d.prepare("UPDATE devices SET last_tick = last_tick - ?").run(sec * 1000); d.close(); };
// "Sign in with Google" through the dev stand-in: start → (Google) → callback
async function googleLogin(c, email, name = "") {
  const start = await c.get("/api/auth/google/start");
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get("location"), ORIGIN).searchParams.get("state");
  const cb = await c.get(`/api/auth/google/callback?state=${state}&code=mock&email=${encodeURIComponent(email)}&name=${encodeURIComponent(name)}`);
  assert.equal(cb.headers.get("location"), "/?login=ok");
  return (await c.get("/api/me")).json;
}

test("guests cannot fly: the free minutes start only after Gmail sign-in", async () => {
  const c = client();
  const me = (await c.get("/api/me")).json;
  assert.equal(me.access.mode, "need_account");
  assert.equal(me.access.canFly, false);
  assert.equal(me.pricing.freeAccountMinutes, 15);
  assert.equal((await c.post("/api/tiles/session")).status, 402);
});

test("free minutes are metered by the server and run out", async () => {
  const c = client();
  await c.get("/api/me");
  assert.equal((await googleLogin(c, "meter@gmail.com")).user.freeLeft, 900);

  const ts = await c.post("/api/tiles/session");
  assert.equal(ts.status, 200);
  const tj = JSON.parse(ts.json.json);
  const uri = tj.root.children[0].content.uri;
  assert.match(uri, /^https:\/\/tile\.googleapis\.com\/v1\/3dtiles\//);
  assert.match(uri, /session=MOCKSESSION/);
  assert.match(uri, /key=/);
  // same device again: reused, not billed twice
  assert.equal((await c.post("/api/tiles/session")).json.reused, true);

  await c.post("/api/flight/tick", { start: true });
  rewindTick(10);
  let t = await c.post("/api/flight/tick");
  assert.equal(t.json.access.freeLeft, 890);
  // one call never counts more than 12 s, even after a long gap
  rewindTick(3600);
  t = await c.post("/api/flight/tick");
  assert.equal(t.json.access.freeLeft, 878);
  // "start" right after a tick is counted normally (it cannot be used to fly for free)
  rewindTick(10);
  t = await c.post("/api/flight/tick", { start: true });
  assert.equal(t.json.access.freeLeft, 868);
  // after a real pause, "start" resets the clock without charging the paused time
  rewindTick(120);
  t = await c.post("/api/flight/tick", { start: true });
  assert.equal(t.json.access.freeLeft, 868);
  const d = db(); d.prepare("UPDATE users SET free_left_s = 20 WHERE email = 'meter@gmail.com'").run(); d.close();
  for (let i = 0; i < 4 && t.json.access.canFly; i++) { rewindTick(12); t = await c.post("/api/flight/tick"); }
  assert.equal(t.json.access.mode, "need_payment");
  assert.equal(t.json.access.canFly, false);
  assert.equal((await c.post("/api/tiles/session")).status, 402);
});

test("top speed: an airliner's at first, one level more after every 3 hours of flying", async () => {
  const c = client();
  await c.get("/api/me");
  const me = await googleLogin(c, "speed@gmail.com");
  assert.deepEqual(me.pricing.speedLevels, [950, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000]);
  assert.equal(me.pricing.speedStepHours, 3);
  assert.deepEqual(me.user.speed, { max: 950, level: 0, levels: 9, next: { kmh: 1500, in: 3 * 3600 } });
  // flying time is counted by the server, on free minutes too
  await c.post("/api/flight/tick", { start: true });
  rewindTick(10);
  let t = await c.post("/api/flight/tick");
  assert.equal(t.json.user.flown, 10);
  assert.equal(t.json.user.speed.next.in, 3 * 3600 - 10);
  const set = (s) => { const d = db(); d.prepare("UPDATE users SET flown_s = ? WHERE email = 'speed@gmail.com'").run(s); d.close(); };
  set(3 * 3600 - 5);
  rewindTick(10);
  t = await c.post("/api/flight/tick");
  assert.equal(t.json.user.speed.max, 1500);
  assert.equal(t.json.user.speed.next.kmh, 2000);
  set(100 * 3600);
  t = await c.post("/api/flight/tick");
  assert.equal(t.json.user.speed.max, 5000);
  assert.equal(t.json.user.speed.next, null);
});

test("CSRF: wrong origin or non-JSON is refused", async () => {
  const c = client();
  assert.equal((await c.post("/api/flight/tick", {}, { Origin: "https://evil.example" })).status, 403);
  const r = await fetch(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "text/plain" }, body: "{}" });
  assert.equal(r.status, 403);
});

test("only Google sign-in exists; a forged callback state is refused", async () => {
  const c = client();
  await c.get("/api/me");
  for (const path of ["/api/auth/register", "/api/auth/login", "/api/auth/verify", "/api/auth/forgot", "/api/auth/reset"])
    assert.equal((await c.post(path, { email: "a@b.co", password: "whatever-123" })).status, 404, path);
  await c.get("/api/auth/google/start");
  const cb = await c.get("/api/auth/google/callback?state=forged&code=mock&email=evil@gmail.com");
  assert.equal(cb.headers.get("location"), "/?login=fail");
  assert.equal((await c.get("/api/me")).json.user, null);
});

let paid;   // shared with the next tests
test("Gmail sign-in → 15 free minutes, once per device", async () => {
  const c = client();
  await c.get("/api/me");
  let me = await googleLogin(c, "Kawa@Gmail.com", "<b>Kawa</b>");
  assert.equal(me.user.freeLeft, 900);
  assert.equal(me.user.email, "kawa@gmail.com");
  assert.equal(me.access.mode, "account_free");
  // signing in again later does not reset the free minutes
  await c.post("/api/auth/logout");
  me = await googleLogin(c, "kawa@gmail.com");
  assert.equal(me.user.freeLeft, 900);

  // a second account on the same device gets no new free minutes
  await c.post("/api/auth/logout");
  me = await googleLogin(c, "second@gmail.com");
  assert.equal(me.user.freeLeft, 0);
  assert.equal(me.access.mode, "need_payment");
  paid = c;
});

test("a map session opened during free time is charged once the player moves on to credit", async () => {
  const c = client();
  await c.get("/api/me");
  assert.equal((await googleLogin(c, "third@gmail.com")).user.freeLeft, 900);
  assert.equal((await c.post("/api/tiles/session")).status, 200);
  await c.post("/api/flight/tick", { start: true });
  const d = db();
  d.prepare("UPDATE users SET free_left_s = 0 WHERE email = 'third@gmail.com'").run();
  rewindTick(10);
  let t = await c.post("/api/flight/tick");
  assert.equal(t.json.access.mode, "need_payment");          // no credit: the free session does not carry on
  assert.equal((await c.post("/api/tiles/session")).status, 402);
  d.prepare("UPDATE users SET balance_milli = 100000 WHERE email = 'third@gmail.com'").run();
  d.close();
  rewindTick(10);
  t = await c.post("/api/flight/tick");
  assert.equal(t.json.access.mode, "paid");
  const charged = 100 - t.json.user.balance;
  assert.ok(charged > 14 && charged < 16, String(charged));   // one session price: 9 × 1.5 × 1.1
  rewindTick(10);
  t = await c.post("/api/flight/tick");
  assert.equal(100 - t.json.user.balance, charged);           // not charged again
  assert.equal((await c.post("/api/tiles/session")).json.reused, true);
});

test("Wayl payment: credited once, signature checked, session charged", async () => {
  const c = paid;
  assert.equal((await c.post("/api/pay/create", { packageId: "nope" })).status, 400);
  const cr = await c.post("/api/pay/create", { packageId: "p10", amount: 1 });
  assert.equal(cr.status, 200, cr.text);
  assert.match(cr.json.url, /\/dev\/wayl\//);
  const ref = cr.json.ref;

  // forged webhook (wrong secret) is rejected and credits nothing
  const body = JSON.stringify({ referenceId: ref, paymentStatus: "Complete", total: "10000" });
  const bad = await fetch(`${ORIGIN}/api/pay/webhook`, { method: "POST", headers: { "Content-Type": "application/json",
    "x-wayl-signature-256": crypto.createHmac("sha256", "guess").update(body).digest("hex") }, body });
  assert.equal(bad.status, 401);
  // even a correctly signed webhook does nothing while Wayl says the link is unpaid
  const d0 = db(); const secret = d0.prepare("SELECT webhook_secret FROM payments WHERE ref = ?").get(ref).webhook_secret; d0.close();
  const signed = await fetch(`${ORIGIN}/api/pay/webhook`, { method: "POST", headers: { "Content-Type": "application/json",
    "x-wayl-signature-256": crypto.createHmac("sha256", secret).update(body).digest("hex") }, body });
  assert.equal(signed.status, 200);
  assert.equal((await c.get(`/api/pay/status/${ref}`)).json.payment.status, "created");

  // pay on the (mock) Wayl page → webhook → credited
  await fetch(`${ORIGIN}/dev/wayl/${ref}/pay`, { method: "POST", redirect: "manual" });
  let st = await c.get(`/api/pay/status/${ref}`);
  assert.equal(st.json.payment.status, "paid");
  assert.equal(st.json.user.balance, 10500);
  // replaying the webhook does not add credit again
  await fetch(`${ORIGIN}/api/pay/webhook`, { method: "POST", headers: { "Content-Type": "application/json",
    "x-wayl-signature-256": crypto.createHmac("sha256", secret).update(body).digest("hex") }, body });
  st = await c.get(`/api/pay/status/${ref}`);
  assert.equal(st.json.user.balance, 10500);

  // someone else cannot read this payment
  const other = client(); await other.get("/api/me");
  assert.equal((await other.get(`/api/pay/status/${ref}`)).status, 401);

  const me = await c.get("/api/me");
  assert.equal(me.json.access.mode, "paid");
  // a fresh device for this user: the new Google session is charged
  const d = db(); d.prepare("DELETE FROM tile_sessions").run(); d.close();
  const ts = await c.post("/api/tiles/session");
  assert.equal(ts.status, 200);
  const after = (await c.get("/api/me")).json;
  assert.ok(after.user.balance < 10500 && after.user.balance > 10480, String(after.user.balance));
  // prices shown to players: 3,000 is the smallest package and buys about 200 hours
  assert.equal(me.json.pricing.packages[0].amount, 3000);
  assert.ok(me.json.pricing.packages[0].hours >= 190, String(me.json.pricing.packages[0].hours));
});

test("admin: password + authenticator code, then dashboard", async () => {
  const { hashPassword, totpNow, newTotpSecret } = await import("../src/security.js");
  const secret = newTotpSecret();
  const d = db();
  d.prepare("INSERT INTO admins(username, password_hash, totp_secret, created_at) VALUES (?,?,?,?)")
    .run("owner", await hashPassword("very-long-admin-password"), secret, Date.now());
  d.close();
  const a = client();
  assert.equal((await a.get("/api/admin/summary")).status, 401);
  assert.equal((await a.post("/api/admin/login", { username: "owner", password: "very-long-admin-password", code: "123456" })).status, 401);
  const ok = await a.post("/api/admin/login", { username: "owner", password: "very-long-admin-password", code: totpNow(secret) });
  assert.equal(ok.status, 200, ok.text);
  // the same code cannot be used twice
  const b = client();
  assert.equal((await b.post("/api/admin/login", { username: "owner", password: "very-long-admin-password", code: totpNow(secret) })).status, 401);

  const s = await a.get("/api/admin/summary");
  assert.equal(s.status, 200);
  assert.equal(s.json.money.revenue, 10000);
  assert.equal(s.json.google.rootsTotal, 1);   // earlier rows were cleared by the payment test
  assert.equal(s.json.tiles.quota, 12000);
  assert.equal(typeof s.json.tiles.lastMinute, "number");
  assert.equal((await a.post("/api/admin/settings", { tileQuotaUsePct: 150 })).status, 400);
  assert.equal((await a.post("/api/admin/settings", { tileQuotaPerMin: 50000 })).json.settings.tileQuotaPerMin, 50000);
  await a.post("/api/admin/settings", { tileQuotaPerMin: 12000 });
  const users = await a.get("/api/admin/users?q=second");
  assert.equal(users.json.users[0].paid, 10000);
  const id = users.json.users[0].id;
  assert.equal((await a.post(`/api/admin/users/${id}/credit`, { amount: 500, note: "gift" })).status, 200);
  assert.equal((await a.post("/api/admin/settings", { minProfitPct: -5 })).status, 400);
  assert.equal((await a.post("/api/admin/settings", { pricePerHourIqd: 250 })).json.settings.pricePerHourIqd, 250);
  // speed levels: rising, at most 5000 km/h
  assert.equal((await a.post("/api/admin/settings", { speedLevels: [950, 800] })).status, 400);
  assert.equal((await a.post("/api/admin/settings", { speedLevels: [950, 6000] })).status, 400);
  const sp = await a.post("/api/admin/settings", { speedLevels: [900, 1600, 5000], speedStepHours: 2 });
  assert.deepEqual(sp.json.settings.speedLevels, [900, 1600, 5000]);
  assert.equal((await a.get("/api/me")).json.pricing.speedStepHours, 2);
  await a.post("/api/admin/settings", { speedLevels: [950, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000], speedStepHours: 3 });
  // a player cookie does not open the admin API
  assert.equal((await paid.get("/api/admin/summary")).status, 401);
});

test("nicknames: default, change, unique (also for look-alike spellings), validated", async () => {
  const a = client(), b = client();
  const ma = await googleLogin(a, "nick.a@gmail.com", "Nick A");
  await googleLogin(b, "nick.b@gmail.com", "Nick B");
  assert.match(ma.user.nick, /^pilot\d+$/);
  const ok = await a.post("/api/me/nick", { nick: "هەڵۆ_کوردی" });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.user.nick, "هەڵۆ_کوردی");
  assert.equal((await b.post("/api/me/nick", { nick: "هەڵۆ_کوردی" })).status, 409);
  assert.equal((await b.post("/api/me/nick", { nick: "هەلو_کوردی" })).status, 409);       // ڵ/ل and ۆ/و fold together
  assert.equal((await b.post("/api/me/nick", { nick: "ab" })).status, 400);
  assert.equal((await b.post("/api/me/nick", { nick: "has space" })).status, 400);
  assert.equal((await b.post("/api/me/nick", { nick: "<script>" })).status, 400);
  assert.equal((await b.post("/api/me/nick", { nick: "Admin_1" })).status, 400);
  assert.equal((await b.post("/api/me/nick", { nick: ma.user.nick })).status, 400);         // someone else's default
  assert.equal((await b.post("/api/me/nick", { nick: "Falcon.KRD" })).status, 200);
  assert.equal((await a.post("/api/me/nick", { nick: "other_name" })).status, 429);        // one change a minute
  assert.equal((await client().post("/api/me/nick", { nick: "nobody_here" })).status, 401);
});

test("weather comes through our server (mocked in dev)", async () => {
  const c = client();
  const w = await c.get("/api/weather?lat=35.56&lng=45.43");
  assert.equal(w.status, 200);
  assert.equal(typeof w.json.cloud, "number");
  assert.equal(w.json.source, "MET Norway");
  assert.equal((await c.get("/api/weather?lat=abc&lng=1")).status, 400);
});

test("radio search comes through our server (mocked in dev), https streams only", async () => {
  const c = client();
  const r = await c.get("/api/radio/search?q=" + encodeURIComponent("قرآن"));
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.stations.length > 0);
  assert.ok(r.json.stations.every(s => s.url.startsWith("https://") && s.name));
  assert.equal((await c.get("/api/radio/search?q=a")).status, 400);
});

test("live TV: the server names the holy mosques' current live video (mocked in dev)", async () => {
  const c = client();
  assert.equal((await c.get("/api/tv/live?place=makkah")).json.video, "mockLive001");
  assert.equal((await c.get("/api/tv/live?place=madinah")).status, 200);
  assert.equal((await c.get("/api/tv/live?place=paris")).status, 400);
});

test("the game page may play radio audio and the live TV player, nothing else framed", async () => {
  const csp = (await client().get("/")).headers.get("content-security-policy");
  assert.match(csp, /media-src 'self' blob: https:/);
  assert.match(csp, /frame-src https:\/\/www\.youtube-nocookie\.com https:\/\/www\.youtube\.com/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("multiplayer: signed-in only, same origin, public players see each other, hidden ones are not sent", async () => {
  const { default: WebSocket } = await import("ws");
  const url = ORIGIN.replace("http", "ws") + "/api/mp";
  const open = (c, origin = ORIGIN) => new Promise((ok) => {
    const ws = new WebSocket(url, { headers: { Origin: origin, Cookie: [...c.jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
    const msgs = [];
    ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
    ws.on("close", (code) => { ws.closedWith = code; });
    ws.on("open", () => ok({ ws, msgs }));
    ws.on("error", () => ok({ ws, msgs }));
  });
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  // a guest is closed with 4001
  const g = await open(client()); await wait(300);
  assert.equal(g.ws.closedWith, 4001);
  const a = client(), b = client();
  await googleLogin(a, "mp.a@gmail.com"); await googleLogin(b, "mp.b@gmail.com");
  // another site cannot open it with the player's cookies
  const evil = await open(a, "https://evil.example"); await wait(300);
  assert.equal(evil.ws.closedWith, 1008);
  const A = await open(a), B = await open(b);
  await wait(200);
  const idA = A.msgs.find(m => m.t === "hi").id, idB = B.msgs.find(m => m.t === "hi").id;
  A.ws.send(JSON.stringify({ t: "me", m: "public", c: "#ff0000", sc: "#00ff00", k: "heli" }));
  A.ws.send(JSON.stringify({ t: "st", x: 45.43, y: 35.56, z: 1500, h: 90, p: 0, r: 0, v: 60 }));
  B.ws.send(JSON.stringify({ t: "st", x: 45.431, y: 35.561, z: 1500, h: 90, p: 0, r: 0, v: 60 }));
  await wait(500);
  // nobody is public until they say so: B has not sent a mode yet, so B gets nobody
  assert.ok(!B.msgs.filter(m => m.t === "w").flatMap(m => m.p).some(p => p[0] === idA), "a player without a mode sees nobody");
  B.ws.send(JSON.stringify({ t: "me", m: "public", c: "#ffffff", sc: "#ffffff", k: "plane" }));
  await wait(500);
  const seen = B.msgs.filter(m => m.t === "w").flatMap(m => m.p).find(p => p[0] === idA);
  assert.ok(seen, "B sees A");
  assert.equal(typeof seen[10], "number", "states carry the sender clock slot");
  const prof = B.msgs.filter(m => m.t === "w").flatMap(m => m.pf || []).find(p => p[0] === idA);
  assert.deepEqual(prof.slice(2, 5), ["#ff0000", "#00ff00", "heli"]);
  // a collision report reaches the other plane only when both are really close (here ~11 m apart)
  B.ws.send(JSON.stringify({ t: "st", x: 45.43, y: 35.5601, z: 1500, h: 90, p: 0, r: 0, v: 60 }));
  await wait(100);
  B.ws.send(JSON.stringify({ t: "hit", id: idA }));
  await wait(300);
  assert.ok(A.msgs.some(m => m.t === "hit" && m.by === idB));
  // only new states are sent: the same state with an older sender clock is dropped
  A.ws.send(JSON.stringify({ t: "st", x: 45.43, y: 35.56, z: 1500, h: 90, p: 0, r: 0, v: 60, ts: 5000 }));
  await wait(250);
  B.msgs.length = 0;
  A.ws.send(JSON.stringify({ t: "st", x: 45.5, y: 35.56, z: 1500, h: 90, p: 0, r: 0, v: 60, ts: 4000 }));
  await wait(300);
  assert.ok(!B.msgs.filter(m => m.t === "w").flatMap(m => m.p).some(p => p[0] === idA), "an older state is not passed on");
  // ready-made chat lines reach the players around
  A.ws.send(JSON.stringify({ t: "say", k: 2 }));
  A.ws.send(JSON.stringify({ t: "say", k: 3 }));            // too soon after the first: dropped
  await wait(300);
  assert.deepEqual(B.msgs.filter(m => m.t === "say").map(m => [m.id, m.k]), [[idA, 2]]);
  // the list of everyone flying, for "fly to a friend"
  B.ws.send(JSON.stringify({ t: "list" }));
  await wait(300);
  const list = B.msgs.find(m => m.t === "list");
  assert.ok(list && list.p.some(p => p[0] === idA && p[1] && p[7] === "heli"));
  // alone (solo): B stops receiving A, and is told A has gone
  A.ws.send(JSON.stringify({ t: "me", m: "solo", c: "#ff0000", sc: "#00ff00", k: "heli" }));
  await wait(300);
  assert.ok(B.msgs.some(m => m.t === "w" && (m.x || []).includes(idA)), "B is told A left");
  B.msgs.length = 0;
  A.ws.send(JSON.stringify({ t: "st", x: 45.43, y: 35.56, z: 1500, h: 90, p: 0, r: 0, v: 60, ts: 9000 }));
  await wait(600);
  assert.ok(!B.msgs.filter(m => m.t === "w").flatMap(m => m.p).some(p => p[0] === idA), "hidden player is not sent");
  // hidden works both ways: a hidden player gets nobody either
  A.msgs.length = 0;
  B.ws.send(JSON.stringify({ t: "st", x: 45.431, y: 35.561, z: 1500, h: 90, p: 0, r: 0, v: 60, ts: 9500 }));
  await wait(400);
  assert.ok(!A.msgs.filter(m => m.t === "w").flatMap(m => m.p).some(p => p[0] === idB), "a hidden player sees nobody");
  A.ws.send(JSON.stringify({ t: "list" }));
  await wait(300);
  assert.deepEqual(A.msgs.find(m => m.t === "list").p, []);
  A.ws.close(); B.ws.close();
});

test("world places: search in any spelling, cells for the map names", async () => {
  const c = client();
  const ku = await c.get("/api/geo/search?q=" + encodeURIComponent("هەولير"));     // typed without the Kurdish ێ
  assert.equal(ku.status, 200);
  assert.equal(ku.json.places[0][0], "هەولێر");
  const en = await c.get("/api/geo/search?q=paris");
  assert.equal(en.json.places[0][1], "Paris");
  assert.equal(en.json.places[0][2], "فەڕەنسا");
  assert.match(en.headers.get("cache-control"), /public/);
  const fa = await c.get("/api/geo/search?q=" + encodeURIComponent("توكيو"));       // Arabic spelling
  assert.equal(fa.json.places[0][1], "Tokyo");
  const cell = await c.get("/api/geo/cell/44/36");
  assert.ok(cell.json.places.some(p => p[0] === "هەولێر"));
  assert.equal((await c.get("/api/geo/cell/400/1")).status, 400);
});

test("ring races: best time per player, only while flying, leaderboard", async () => {
  const a = client(), b = client();
  await googleLogin(a, "race.a@gmail.com"); await googleLogin(b, "race.b@gmail.com");
  assert.equal((await client().post("/api/race/finish", { course: "p:hawler", ms: 60000 })).status, 401);
  assert.equal((await a.post("/api/race/finish", { course: "p:hawler", ms: 60000 })).status, 409, "must be flying");
  await a.post("/api/flight/tick", { start: true }); await b.post("/api/flight/tick", { start: true });
  assert.equal((await a.post("/api/race/finish", { course: "p:hawler", ms: 900 })).status, 400, "impossibly fast");
  assert.equal((await a.post("/api/race/finish", { course: "x:1", ms: 60000 })).status, 400);
  assert.equal((await a.post("/api/race/finish", { course: "d:2001-01-01", ms: 60000 })).status, 400, "old daily race");
  let r = await a.post("/api/race/finish", { course: "p:hawler", ms: 61000 });
  assert.equal(r.status, 200); assert.equal(r.json.record, true); assert.equal(r.json.me.rank, 1);
  r = await b.post("/api/race/finish", { course: "p:hawler", ms: 55000, kind: "heli" });
  assert.equal(r.json.me.rank, 1);
  r = await a.post("/api/race/finish", { course: "p:hawler", ms: 70000 });
  assert.equal(r.json.record, false); assert.equal(r.json.me.ms, 61000); assert.equal(r.json.me.rank, 2);
  const top = await client().get("/api/race/top?course=p:hawler");
  assert.deepEqual(top.json.top.map(t => t.ms), [55000, 61000]);
  assert.equal(top.json.top[0].kind, "heli");
  assert.equal(top.json.total, 2);
});

test("logos: stored once per content, served, shown to other players with the plane text; the admin can remove one", async () => {
  const { default: WebSocket } = await import("ws");
  const { hashPassword, totpNow, newTotpSecret } = await import("../src/security.js");
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const a = client(), b = client();
  await googleLogin(a, "logo.a@gmail.com"); await googleLogin(b, "logo.b@gmail.com");
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]);
  const url = "data:image/jpeg;base64," + jpg.toString("base64");
  assert.equal((await client().post("/api/me/logo", { image: url })).status, 401);
  assert.equal((await a.post("/api/me/logo", { image: "data:image/png;base64," + jpg.toString("base64") })).status, 400, "bytes must match the type");
  assert.equal((await a.post("/api/me/logo", { image: "data:image/jpeg;base64," + Buffer.concat([jpg, Buffer.alloc(41 * 1024)]).toString("base64") })).status, 400, "too big");
  assert.equal((await a.post("/api/me/logo", { image: "javascript:alert(1)" })).status, 400);
  const up = await a.post("/api/me/logo", { image: url });
  assert.equal(up.status, 200);
  const hash = up.json.logo;
  assert.match(hash, /^[0-9a-f]{32}$/);
  const img = await fetch(ORIGIN + "/api/logo/" + hash);
  assert.equal(img.headers.get("content-type"), "image/jpeg");
  assert.match(img.headers.get("cache-control"), /immutable/);
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(jpg));
  assert.equal((await fetch(ORIGIN + "/api/logo/../../etc")).status, 404);
  assert.equal((await a.get("/api/me")).json.user.logo, hash);
  // the other player gets the logo and the text in the profile
  const open = (c) => new Promise((ok) => {
    const ws = new WebSocket(ORIGIN.replace("http", "ws") + "/api/mp", { headers: { Origin: ORIGIN, Cookie: [...c.jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
    const msgs = []; ws.on("message", (d) => msgs.push(JSON.parse(d.toString()))); ws.on("open", () => ok({ ws, msgs }));
  });
  const A = await open(a), B = await open(b);
  await wait(200);
  const idA = A.msgs.find(m => m.t === "hi").id;
  A.ws.send(JSON.stringify({ t: "me", vis: true, c: "#ffffff", sc: "#ffffff", k: "plane", tx: "\u202eکوردستان" }));   // an old page: vis = public
  B.ws.send(JSON.stringify({ t: "me", m: "public", c: "#ffffff", sc: "#ffffff", k: "plane" }));
  A.ws.send(JSON.stringify({ t: "st", x: 44.0, y: 36.0, z: 1500, h: 0, p: 0, r: 0, v: 60, ts: 1 }));
  B.ws.send(JSON.stringify({ t: "st", x: 44.001, y: 36.0, z: 1500, h: 0, p: 0, r: 0, v: 60, ts: 1 }));
  await wait(500);
  const prof = B.msgs.filter(m => m.t === "w").flatMap(m => m.pf || []).find(p => p[0] === idA);
  assert.deepEqual(prof.slice(5), [hash, "کوردستان"], "logo and cleaned-up text");
  // the admin removes it: gone for the player and for whoever sees them
  const secret = newTotpSecret(), d = db();
  d.prepare("INSERT INTO admins(username, password_hash, totp_secret, created_at) VALUES (?,?,?,?)").run("logoadmin", await hashPassword("another-long-admin-password"), secret, Date.now());
  const userId = d.prepare("SELECT id FROM users WHERE email = ?").get("logo.a@gmail.com").id;
  d.close();
  const adm = client();
  assert.equal((await adm.post("/api/admin/login", { username: "logoadmin", password: "another-long-admin-password", code: totpNow(secret) })).status, 200);
  assert.equal((await adm.get(`/api/admin/users/${userId}`)).json.user.logo, hash);
  B.msgs.length = 0;
  assert.equal((await adm.post(`/api/admin/users/${userId}/logo-clear`, {})).status, 200);
  A.ws.send(JSON.stringify({ t: "st", x: 44.0, y: 36.0, z: 1500, h: 0, p: 0, r: 0, v: 60, ts: 2 }));
  await wait(400);
  assert.equal((await a.get("/api/me")).json.user.logo, null);
  const after = B.msgs.filter(m => m.t === "w").flatMap(m => m.pf || []).find(p => p[0] === idA);
  assert.equal(after[5], "");
  A.ws.close(); B.ws.close();
});

test("online modes: friends see friends, rooms by code, public only with public, blocks hide both ways", async () => {
  const { default: WebSocket } = await import("ws");
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const open = (c) => new Promise((ok) => {
    const ws = new WebSocket(ORIGIN.replace("http", "ws") + "/api/mp", { headers: { Origin: ORIGIN, Cookie: [...c.jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
    const msgs = []; ws.on("message", (d) => msgs.push(JSON.parse(d.toString()))); ws.on("open", () => ok({ ws, msgs }));
  });
  const seen = (X, id) => X.msgs.filter(m => m.t === "w").flatMap(m => m.p).some(p => p[0] === id);
  const me = (X, m, room) => X.ws.send(JSON.stringify({ t: "me", m, room, c: "#ffffff", sc: "#ffffff", k: "plane" }));
  let ts = 1;
  const fly = (...all) => { ts++; all.forEach(([X, dx], i) => X.ws.send(JSON.stringify({ t: "st", x: 44.5 + dx, y: 36.5, z: 1500, h: 0, p: 0, r: 0, v: 60, ts }))); };
  const a = client(), b = client(), c3 = client();
  assert.equal((await client().get("/api/friends")).status, 401);
  await googleLogin(a, "fr.a@gmail.com"); await googleLogin(b, "fr.b@gmail.com"); await googleLogin(c3, "fr.c@gmail.com");
  assert.equal((await a.post("/api/me/nick", { nick: "ڕێبوار" })).status, 200);
  assert.equal((await b.post("/api/me/nick", { nick: "Shilan" })).status, 200);
  const A = await open(a), B = await open(b), C = await open(c3);
  await wait(200);
  const idA = A.msgs.find(m => m.t === "hi").id, idB = B.msgs.find(m => m.t === "hi").id, idC = C.msgs.find(m => m.t === "hi").id;
  const all = [[A, 0], [B, 0.001], [C, 0.002]];

  // friends mode, not friends yet: nobody
  me(A, "friends"); me(B, "friends"); me(C, "public"); fly(...all);
  await wait(500);
  assert.ok(!seen(B, idA) && !seen(A, idB), "strangers in friends mode do not see each other");
  assert.ok(!seen(C, idA), "a public player does not see someone flying with friends only");

  // A asks B by nickname (any spelling of it), B is told at once and accepts
  assert.equal((await a.post("/api/friends/request", { nick: "ریبوار" })).status, 400, "asking oneself");
  assert.equal((await a.post("/api/friends/request", { nick: "nobody-here" })).status, 404);
  let r = await a.post("/api/friends/request", { nick: "SHILAN" });
  assert.equal(r.status, 200); assert.deepEqual(r.json.outgoing.map(x => x.nick), ["Shilan"]);
  await wait(200);
  assert.ok(B.msgs.some(m => m.t === "fr" && m.k === "req" && m.nick === "ڕێبوار"));
  r = await b.get("/api/friends");
  const reqA = r.json.incoming.find(x => x.nick === "ڕێبوار");
  assert.ok(reqA);
  r = await b.post("/api/friends/accept", { id: reqA.id });
  assert.equal(r.status, 200); assert.equal(r.json.friends[0].nick, "ڕێبوار");
  await wait(200);
  assert.ok(A.msgs.some(m => m.t === "fr" && m.k === "ok" && m.nick === "Shilan"));
  fly(...all); await wait(500);
  assert.ok(seen(B, idA) && seen(A, idB), "friends see each other");
  assert.ok(!seen(C, idA), "still not the public player");
  assert.equal((await a.get("/api/friends")).json.friends[0].flying, true);
  A.ws.send(JSON.stringify({ t: "list" })); await wait(300);
  assert.deepEqual(A.msgs.find(m => m.t === "list").p.map(p => [p[0], p[9]]), [[idB, 1]], "the list: only who A may see, friends marked");

  // A goes public: now the public player and A see each other (and B, a friend, still does)
  me(A, "public"); fly(...all); await wait(500);
  assert.ok(seen(C, idA) && seen(A, idC));
  // C asks A by the plane it sees; A blocks C instead: gone for both, and C cannot ask again
  assert.equal((await c3.post("/api/friends/request", { peer: idA })).status, 200);
  assert.equal((await c3.post("/api/friends/request", { peer: idB })).status, 404, "a plane C cannot see is unknown");
  A.msgs.length = 0; C.msgs.length = 0;
  r = await a.post("/api/friends/block", { peer: idC });
  assert.equal(r.status, 200); assert.equal(r.json.blocked.length, 1); assert.equal(r.json.incoming.length, 0, "the request is gone with the block");
  fly(...all); await wait(500);
  assert.ok(C.msgs.some(m => m.t === "w" && (m.x || []).includes(idA)), "C is told A left");
  C.msgs.length = 0; A.msgs.length = 0;
  fly(...all); await wait(400);
  assert.ok(!seen(C, idA) && !seen(A, idC), "blocked both ways");
  assert.equal((await c3.post("/api/friends/request", { nick: "ڕێبوار" })).status, 404, "a blocked player learns nothing");

  // a private room: only the same code
  me(B, "room", "KRD7Q2"); me(C, "room", "krd7q2");
  fly(...all); await wait(500);
  B.msgs.length = 0; A.msgs.length = 0;
  fly(...all); await wait(500);
  assert.ok(seen(B, idC), "same room code (any case)");
  assert.ok(!seen(B, idA) && !seen(A, idB), "a room hides even friends outside it");
  assert.equal(B.msgs.filter(m => m.t === "w").at(-1).rn, 2, "players in the room");
  me(A, "room", "BAD"); fly(...all); await wait(400);
  A.msgs.length = 0; fly(...all); await wait(400);
  assert.ok(!seen(A, idB) && !seen(A, idC), "a bad code means alone, never public");

  // unfriend
  r = await b.post("/api/friends/remove", { id: reqA.id });
  assert.equal(r.json.friends.length, 0);
  A.ws.close(); B.ws.close(); C.ws.close();
});

test("Google's per-minute tile limit is shared out between the players flying", async () => {
  const cs = [];
  for (let i = 0; i < 5; i++) {
    const c = client();
    await c.get("/api/me");
    await googleLogin(c, `tiles${i}@gmail.com`);
    const ts = await c.post("/api/tiles/session");
    assert.equal(ts.status, 200);
    assert.ok(ts.json.tiles.budget > 0);
    cs.push(c);
  }
  const first = await cs[0].post("/api/flight/tick", { start: true, tiles: 0 });
  assert.ok(first.json.tiles.budget <= 3000);
  // five players each asking for far more than the quota (12,000/min, 80 % used) would allow
  for (let round = 0; round < 2; round++) {
    for (const c of cs) { rewindTick(10); await c.post("/api/flight/tick", { start: round === 0, tiles: 1000 }); }
  }
  await new Promise(r => setTimeout(r, 2100));          // the budget is worked out at most every 2 s
  const t = await cs[0].post("/api/flight/tick", { tiles: "lots" });   // junk is read as 0
  assert.equal(t.status, 200);
  assert.ok(t.json.tiles.budget <= 9600 / 5, `budget ${t.json.tiles.budget}`);
  assert.ok(t.json.tiles.budget >= 30);
  // every report is saved per player and day: tiles and the flying seconds they were sent in
  const d = db();
  const rows = d.prepare("SELECT t.tiles, t.seconds FROM tile_usage t JOIN users u ON u.id = t.user_id WHERE u.email LIKE 'tiles%'").all();
  d.close();
  assert.equal(rows.length, 5);
  assert.ok(rows.every(r => r.tiles === 2000), JSON.stringify(rows));
  assert.ok(rows.some(r => r.seconds >= 10), JSON.stringify(rows));
});

test("each player's busiest minute of tile requests is saved", async () => {
  const c = client();
  await c.get("/api/me");
  await googleLogin(c, "tilepeak@gmail.com");
  assert.equal((await c.post("/api/tiles/session")).status, 200);
  await c.post("/api/flight/tick", { start: true, tiles: 0 });
  for (let i = 0; i < 6; i++) { rewindTick(10); await c.post("/api/flight/tick", { tiles: 500 }); }
  const d = db();
  const r = d.prepare("SELECT SUM(t.tiles) tiles, SUM(t.seconds) s, MAX(t.peak) peak FROM tile_usage t JOIN users u ON u.id = t.user_id WHERE u.email = 'tilepeak@gmail.com'").get();
  d.close();
  assert.equal(r.tiles, 3000);
  assert.equal(r.s, 60);
  assert.equal(r.peak, 3000);            // 3,000 tiles in its last 60 s of flying
});

test("activities and national events are served data-driven for web and desktop", async () => {
  const c = client();
  const act = await c.get("/api/activities");
  assert.equal(act.status, 200);
  assert.ok(Array.isArray(act.json.tours) && act.json.tours.length >= 6);
  assert.ok(act.json.tours.some(t => t.id === "hamilton"));
  assert.ok(Array.isArray(act.json.billboards) && act.json.billboards.length >= 2);

  const ev = await c.get("/api/events");
  assert.equal(ev.status, 200);
  assert.ok(typeof ev.json.day === "string");
  assert.ok(Array.isArray(ev.json.events) && ev.json.events.length >= 8);
});


test("desktop app sign-in: browser → Google → loopback code → token with the PKCE verifier", async () => {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const browser = client();
  assert.equal((await browser.get(`/api/auth/desktop/start?c=${challenge}&p=1234`)).status, 400);   // only the app's ports
  assert.equal((await browser.get(`/api/auth/desktop/start?c=short&p=47615`)).status, 400);
  const start = await browser.get(`/api/auth/desktop/start?c=${challenge}&p=47615`);
  assert.equal(start.status, 302);
  assert.equal(start.headers.get("location"), "/api/auth/google/start");
  const g = await browser.get("/api/auth/google/start");
  const state = new URL(g.headers.get("location"), ORIGIN).searchParams.get("state");
  const cb = await browser.get(`/api/auth/google/callback?state=${state}&code=mock&email=desk@gmail.com`);
  const back = new URL(cb.headers.get("location"));
  assert.equal(back.origin, "http://127.0.0.1:47615");
  assert.equal(back.pathname, "/asman/done");
  const code = back.searchParams.get("code");
  assert.ok(code && code.length >= 30);

  // the app (no cookies of the browser) trades the code + verifier for a session
  const desk = client();
  const tok = await desk.post("/api/auth/desktop/token", { code, verifier });
  assert.equal(tok.status, 200);
  desk.jar.set(tok.json.cookie, tok.json.token);
  const me = (await desk.get("/api/me")).json;
  assert.equal(me.user.email, "desk@gmail.com");
  assert.equal(me.access.canFly, true);
  // a code works once
  assert.equal((await client().post("/api/auth/desktop/token", { code, verifier })).status, 400);

  // a stolen code without the right verifier is useless, and burnt by the wrong try
  const v2 = crypto.randomBytes(32).toString("base64url");
  const b2 = client();
  await b2.get(`/api/auth/desktop/start?c=${crypto.createHash("sha256").update(v2).digest("base64url")}&p=47616`);
  const s2 = new URL((await b2.get("/api/auth/google/start")).headers.get("location"), ORIGIN).searchParams.get("state");
  const code2 = new URL((await b2.get(`/api/auth/google/callback?state=${s2}&code=mock&email=desk2@gmail.com`)).headers.get("location")).searchParams.get("code");
  assert.equal((await client().post("/api/auth/desktop/token", { code: code2, verifier })).status, 400);
  assert.equal((await client().post("/api/auth/desktop/token", { code: code2, verifier: v2 })).status, 400);

  // the normal web sign-in is unchanged
  assert.equal((await googleLogin(client(), "web.after.desk@gmail.com")).user.email, "web.after.desk@gmail.com");
});
