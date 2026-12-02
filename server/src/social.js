// Friends and blocks. Online play no longer shows everyone to everyone: a player flies alone, with friends,
// in a private room (a code they share) or in the public sky. Friends are mutual (one asks, the other
// accepts); a block hides two players from each other in every mode and ends any friendship between them.
import { db, now } from "./db.js";
import { nickKey, ensureNick } from "./nick.js";
import { byDevice } from "./cookies.js";

const MAX_FRIENDS = 300, MAX_PENDING = 50;
const NICK = "COALESCE(u.nick, 'pilot' || u.id)";

const pair = (x, y) => db.prepare("SELECT * FROM friends WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)").get(x, y, y, x);
export function friendIds(userId) {
  return db.prepare("SELECT CASE WHEN a = ? THEN b ELSE a END id FROM friends WHERE (a = ? OR b = ?) AND status = 'ok'")
    .all(userId, userId, userId).map(r => r.id);
}
// both directions: whoever this player blocked and whoever blocked this player
export function blockIds(userId) {
  return db.prepare("SELECT blocked_id id FROM blocks WHERE user_id = ? UNION SELECT user_id FROM blocks WHERE blocked_id = ?")
    .all(userId, userId).map(r => r.id);
}
const blockedEither = (x, y) => Boolean(db.prepare("SELECT 1 FROM blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?)").get(x, y, y, x));

function lists(app, userId) {
  const friends = db.prepare(`SELECT u.id, ${NICK} nick FROM friends f JOIN users u ON u.id = CASE WHEN f.a = ? THEN f.b ELSE f.a END
                              WHERE (f.a = ? OR f.b = ?) AND f.status = 'ok' AND u.status = 'active' ORDER BY nick COLLATE NOCASE`).all(userId, userId, userId);
  const incoming = db.prepare(`SELECT u.id, ${NICK} nick FROM friends f JOIN users u ON u.id = f.a
                               WHERE f.b = ? AND f.status = 'pending' AND u.status = 'active' ORDER BY f.created_at DESC`).all(userId);
  const outgoing = db.prepare(`SELECT u.id, ${NICK} nick FROM friends f JOIN users u ON u.id = f.b
                               WHERE f.a = ? AND f.status = 'pending' ORDER BY f.created_at DESC`).all(userId);
  const blocked = db.prepare(`SELECT u.id, ${NICK} nick FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.user_id = ? ORDER BY b.created_at DESC`).all(userId);
  // "flying" only when the friend is in the air where friends can see them (not alone, not in a room)
  const flying = app.mpFlying ? app.mpFlying(friends.map(f => f.id)) : new Set();
  return { friends: friends.map(f => ({ ...f, flying: flying.has(f.id) })), incoming, outgoing, blocked };
}

export function registerSocialRoutes(app) {
  // every friends route is for signed-in players only
  const signedIn = { preHandler: async (req, reply) => { if (!req.user) return reply.code(401).send({ error: "need_account" }); } };
  const perHour = (max) => ({ ...signedIn, config: { rateLimit: { max, timeWindow: "1 hour", keyGenerator: byDevice } } });
  const changed = (...ids) => { if (app.mpSocial) app.mpSocial(ids); };
  const notify = (id, msg) => { if (app.mpNotify) app.mpNotify(id, msg); };
  const active = (id) => Number.isInteger(id) && Boolean(db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(id));
  // the other player: by nickname, or by the random id of a plane this player can see in the air right now
  // (never by a bare user id: that would let anyone send requests to every account in turn)
  function other(req, b) {
    if (typeof b.peer === "string" && b.peer.length <= 16) return app.mpPeerUser ? app.mpPeerUser(req.user.id, b.peer) : null;
    if (typeof b.nick === "string" && b.nick.length <= 40) {
      const k = nickKey(b.nick.trim());
      return k.length >= 3 ? db.prepare("SELECT id FROM users WHERE nick_key = ? AND status = 'active'").get(k)?.id ?? null : null;
    }
    return null;
  }

  app.get("/api/friends", { ...signedIn, config: { rateLimit: { max: 60, timeWindow: "1 minute", keyGenerator: byDevice } } }, async (req) => lists(app, req.user.id));

  app.post("/api/friends/request", perHour(40), async (req, reply) => {
    const me = req.user.id, b = req.body || {}, id = other(req, b);
    // a block in either direction looks like an unknown name: the blocked player learns nothing
    if (!id || blockedEither(me, id)) return reply.code(404).send({ error: "not_found" });
    if (id === me) return reply.code(400).send({ error: "self" });
    const row = pair(me, id);
    if (row && row.status === "pending" && row.b === me) {          // they asked first: this is a yes
      db.prepare("UPDATE friends SET status = 'ok' WHERE a = ? AND b = ?").run(id, me);
      notify(id, { t: "fr", k: "ok", nick: ensureNick(req.user).nick });
      changed(me, id);
    } else if (!row) {
      if (friendIds(me).length >= MAX_FRIENDS) return reply.code(409).send({ error: "too_many" });
      if (db.prepare("SELECT COUNT(*) n FROM friends WHERE a = ? AND status = 'pending'").get(me).n >= MAX_PENDING) return reply.code(429).send({ error: "too_many" });
      db.prepare("INSERT INTO friends(a, b, status, created_at) VALUES (?,?, 'pending', ?)").run(me, id, now());
      notify(id, { t: "fr", k: "req", nick: ensureNick(req.user).nick });
    }
    return lists(app, me);
  });

  app.post("/api/friends/accept", perHour(120), async (req, reply) => {
    const me = req.user.id, id = req.body && req.body.id;
    if (!active(id)) return reply.code(404).send({ error: "not_found" });
    const r = db.prepare("UPDATE friends SET status = 'ok' WHERE a = ? AND b = ? AND status = 'pending'").run(id, me);
    if (!r.changes) return reply.code(404).send({ error: "not_found" });
    notify(id, { t: "fr", k: "ok", nick: ensureNick(req.user).nick });
    changed(me, id);
    return lists(app, me);
  });

  // unfriend, decline a request or take back one's own request
  app.post("/api/friends/remove", perHour(120), async (req, reply) => {
    const me = req.user.id, id = req.body && req.body.id;
    if (!Number.isInteger(id)) return reply.code(400).send({ error: "bad_request" });
    db.prepare("DELETE FROM friends WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)").run(me, id, id, me);
    changed(me, id);
    return lists(app, me);
  });

  app.post("/api/friends/block", perHour(60), async (req, reply) => {
    const me = req.user.id, b = req.body || {};
    // a player in the air (peer), or someone already in this player's lists (id)
    const id = typeof b.peer === "string" ? other(req, b) : (Number.isInteger(b.id) && pair(me, b.id) ? b.id : null);
    if (!id || id === me) return reply.code(404).send({ error: "not_found" });
    db.transaction(() => {
      db.prepare("INSERT OR IGNORE INTO blocks(user_id, blocked_id, created_at) VALUES (?,?,?)").run(me, id, now());
      db.prepare("DELETE FROM friends WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)").run(me, id, id, me);
    })();
    changed(me, id);
    return lists(app, me);
  });

  app.post("/api/friends/unblock", perHour(60), async (req, reply) => {
    const me = req.user.id, id = req.body && req.body.id;
    if (!Number.isInteger(id)) return reply.code(400).send({ error: "bad_request" });
    db.prepare("DELETE FROM blocks WHERE user_id = ? AND blocked_id = ?").run(me, id);
    changed(me, id);
    return lists(app, me);
  });
}
