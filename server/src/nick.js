// Public nicknames ("handles") for multiplayer: unique, changeable, shown above the plane.
import { db, now } from "./db.js";

const RESERVED = ["admin", "administrator", "support", "moderator", "asmani", "system", "server", "ئەدمین", "بەڕێوەبەر"];
// fold case, Arabic/Kurdish letter variants and invisible marks so "Ali", "ALI" and "عەلی"/"علي" style look-alikes collide
export function nickKey(n) {
  return String(n).normalize("NFKC").toLowerCase()
    .replace(/[ً-ْـ​-‏]/g, "")
    .replace(/ك/g, "ک").replace(/[يى]/g, "ی").replace(/[ەةه]/g, "ه").replace(/ڕ/g, "ر").replace(/ڵ/g, "ل")
    .replace(/ێ/g, "ی").replace(/ۆ/g, "و").replace(/[أإآ]/g, "ا").replace(/[._-]/g, "");
}
// 3–20 letters/digits (any script), plus _ . - inside; no spaces
export function checkNick(raw, userId) {
  const n = String(raw || "").normalize("NFKC").trim();
  if (n.length < 3 || n.length > 20) return { error: "nick_length" };
  if (!/^[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}_.-]*[\p{L}\p{N}\p{M}])?$/u.test(n)) return { error: "nick_chars" };
  const key = nickKey(n);
  if (key.length < 3) return { error: "nick_length" };
  if (RESERVED.some(r => key.includes(nickKey(r)))) return { error: "nick_reserved" };
  const m = /^pilot(\d+)$/.exec(key);                      // pilotNNN is everyone's default; only NNN may use it
  if (m && Number(m[1]) !== userId) return { error: "nick_reserved" };
  return { nick: n, key };
}
export function ensureNick(user) {
  if (!user || user.nick) return user;
  const nick = `pilot${user.id}`;
  db.prepare("UPDATE users SET nick = ?, nick_key = ? WHERE id = ? AND nick IS NULL").run(nick, nickKey(nick), user.id);
  return { ...user, nick };
}
export function setNick(userId, raw) {
  const c = checkNick(raw, userId);
  if (c.error) return c;
  const u = db.prepare("SELECT nick, nick_changed_at FROM users WHERE id = ?").get(userId);
  if (u && u.nick === c.nick) return { nick: c.nick };
  if (u && now() - u.nick_changed_at < 60e3) return { error: "nick_wait" };
  const other = db.prepare("SELECT id FROM users WHERE nick_key = ? AND id != ?").get(c.key, userId);
  if (other) return { error: "nick_taken" };
  try { db.prepare("UPDATE users SET nick = ?, nick_key = ?, nick_changed_at = ? WHERE id = ?").run(c.nick, c.key, now(), userId); }
  catch (e) { if (String(e.message).includes("UNIQUE")) return { error: "nick_taken" }; throw e; }
  return { nick: c.nick };
}
