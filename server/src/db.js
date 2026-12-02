// SQLite (WAL) database. Money is stored as integer milli-dinars (1 IQD = 1000) so there is no float rounding.
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { config, DEFAULT_SETTINGS } from "./config.js";

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
export const db = new Database(config.dbPath);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

const MIGRATIONS = [
  `
  CREATE TABLE users (
    id              INTEGER PRIMARY KEY,
    email           TEXT UNIQUE COLLATE NOCASE,
    name            TEXT NOT NULL DEFAULT '',
    password_hash   TEXT,
    google_sub      TEXT UNIQUE,
    email_verified  INTEGER NOT NULL DEFAULT 0,
    free_left_s     INTEGER NOT NULL DEFAULT 0,
    balance_milli   INTEGER NOT NULL DEFAULT 0 CHECK (balance_milli >= 0),
    status          TEXT NOT NULL DEFAULT 'active',
    failed_logins   INTEGER NOT NULL DEFAULT 0,
    locked_until    INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    last_seen       INTEGER
  );
  CREATE TABLE devices (
    id                TEXT PRIMARY KEY,          -- sha256 of the device cookie
    ip_hash           TEXT,
    anon_free_left_s  INTEGER NOT NULL DEFAULT 0,
    bonus_user_id     INTEGER REFERENCES users(id),
    user_id           INTEGER REFERENCES users(id),
    last_tick         INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    last_seen         INTEGER NOT NULL
  );
  CREATE INDEX devices_ip ON devices(ip_hash, created_at);
  CREATE INDEX devices_seen ON devices(last_seen);
  CREATE TABLE sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    ip_hash     TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE TABLE email_codes (
    id          INTEGER PRIMARY KEY,
    email       TEXT NOT NULL COLLATE NOCASE,
    purpose     TEXT NOT NULL,                  -- verify | reset
    code_hash   TEXT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL
  );
  CREATE INDEX email_codes_email ON email_codes(email, purpose);
  CREATE TABLE tile_sessions (                  -- one row = one billable Google root request
    id           INTEGER PRIMARY KEY,
    device_id    TEXT NOT NULL,
    user_id      INTEGER,
    mode         TEXT NOT NULL,                  -- anon_free | account_free | paid
    json         TEXT NOT NULL,
    cost_milli   INTEGER NOT NULL,               -- what Google charges you
    charged_milli INTEGER NOT NULL DEFAULT 0,    -- what the player paid for it
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX tile_sessions_device ON tile_sessions(device_id, created_at);
  CREATE INDEX tile_sessions_created ON tile_sessions(created_at);
  CREATE TABLE usage (                          -- flight time per day
    day           TEXT NOT NULL,
    device_id     TEXT NOT NULL,
    user_id       INTEGER NOT NULL DEFAULT 0,
    mode          TEXT NOT NULL,
    seconds       INTEGER NOT NULL DEFAULT 0,
    charged_milli INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, device_id, user_id, mode)
  );
  CREATE INDEX usage_user ON usage(user_id);
  CREATE TABLE payments (
    id              INTEGER PRIMARY KEY,
    ref             TEXT NOT NULL UNIQUE,
    user_id         INTEGER NOT NULL REFERENCES users(id),
    package_id      TEXT NOT NULL,
    amount_iqd      INTEGER NOT NULL,
    credit_milli    INTEGER NOT NULL,
    status          TEXT NOT NULL DEFAULT 'created',   -- created | paid | failed
    wayl_status     TEXT,
    wayl_id         TEXT,
    wayl_url        TEXT,
    webhook_secret  TEXT NOT NULL,
    commission_iqd  INTEGER NOT NULL DEFAULT 0,
    payment_method  TEXT,
    created_at      INTEGER NOT NULL,
    paid_at         INTEGER,
    checked_at      INTEGER
  );
  CREATE INDEX payments_user ON payments(user_id);
  CREATE INDEX payments_status ON payments(status, created_at);
  CREATE TABLE ledger (
    id            INTEGER PRIMARY KEY,
    user_id       INTEGER NOT NULL REFERENCES users(id),
    delta_milli   INTEGER NOT NULL,
    balance_milli INTEGER NOT NULL,
    kind          TEXT NOT NULL,                  -- purchase | root | admin
    ref           TEXT,
    note          TEXT,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX ledger_user ON ledger(user_id, created_at);
  CREATE TABLE admins (
    id             INTEGER PRIMARY KEY,
    username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash  TEXT NOT NULL,
    totp_secret    TEXT NOT NULL,
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    failed_logins  INTEGER NOT NULL DEFAULT 0,
    locked_until   INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    last_login     INTEGER
  );
  CREATE TABLE admin_sessions (
    token_hash  TEXT PRIMARY KEY,
    admin_id    INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    ip_hash     TEXT
  );
  CREATE TABLE audit (
    id         INTEGER PRIMARY KEY,
    admin_id   INTEGER,
    action     TEXT NOT NULL,
    target     TEXT,
    detail     TEXT,
    ip_hash    TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 2: public nickname for multiplayer (nick_key = folded form, so look-alike spellings count as taken)
  `
  ALTER TABLE users ADD COLUMN nick TEXT;
  ALTER TABLE users ADD COLUMN nick_key TEXT;
  ALTER TABLE users ADD COLUMN nick_changed_at INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX users_nick_key ON users(nick_key);
  `,
  // 3: ring races: each player's best time per course (course = "p:<place>" or "d:<day>" for the daily race)
  `
  CREATE TABLE race_times (
    course   TEXT NOT NULL,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ms       INTEGER NOT NULL,
    kind     TEXT NOT NULL DEFAULT 'plane',
    runs     INTEGER NOT NULL DEFAULT 1,
    at       INTEGER NOT NULL,
    PRIMARY KEY (course, user_id)
  );
  CREATE INDEX race_times_course ON race_times(course, ms);
  `,
  // 4: each player's own logo, shown on their plane to everyone (small JPEG/PNG, stored once per content hash)
  `
  ALTER TABLE users ADD COLUMN logo_hash TEXT;
  CREATE TABLE logos (
    hash        TEXT PRIMARY KEY,
    mime        TEXT NOT NULL,
    data        BLOB NOT NULL,
    created_at  INTEGER NOT NULL
  );
  `,
  // 5: friends (one row per pair: a asked b; pending until b accepts) and blocks (a blocked player and the
  //    blocker never see each other online, whatever mode either of them flies in)
  `
  CREATE TABLE friends (
    a           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    b           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status      TEXT NOT NULL DEFAULT 'pending',      -- pending | ok
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (a, b)
  );
  CREATE INDEX friends_b ON friends(b, status);
  CREATE TABLE blocks (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (user_id, blocked_id)
  );
  CREATE INDEX blocks_blocked ON blocks(blocked_id);
  `,
  // 6: total flying time per player (it unlocks higher top speeds), counted from the usage so far
  `
  ALTER TABLE users ADD COLUMN flown_s INTEGER NOT NULL DEFAULT 0;
  UPDATE users SET flown_s = COALESCE((SELECT SUM(seconds) FROM usage WHERE usage.user_id = users.id), 0);
  `,
  // 7: Google tile requests per player and day (average = tiles / flying minutes, peak = busiest minute),
  //    and the busiest minute of all players together per day, to see in time when the quota gets tight
  `
  CREATE TABLE tile_usage (
    day      TEXT NOT NULL,
    user_id  INTEGER NOT NULL DEFAULT 0,
    tiles    INTEGER NOT NULL DEFAULT 0,
    seconds  INTEGER NOT NULL DEFAULT 0,          -- flying time the tiles were sent in
    peak     INTEGER NOT NULL DEFAULT 0,          -- most tiles in one minute of flying
    PRIMARY KEY (day, user_id)
  );
  CREATE INDEX tile_usage_user ON tile_usage(user_id);
  CREATE TABLE tile_days (
    day      TEXT PRIMARY KEY,
    peak     INTEGER NOT NULL DEFAULT 0,          -- all players together, busiest minute
    peak_at  INTEGER,
    flying   INTEGER NOT NULL DEFAULT 0           -- players flying in that minute
  );
  `,
];

{
  const v = db.pragma("user_version", { simple: true });
  for (let i = v; i < MIGRATIONS.length; i++) {
    db.transaction(() => { db.exec(MIGRATIONS[i]); db.pragma(`user_version = ${i + 1}`); })();
  }
}

/* ---------------- settings ---------------- */
let cache = null;
export function getSettings() {
  if (cache) return cache;
  const s = structuredClone(DEFAULT_SETTINGS);
  for (const { key, value } of db.prepare("SELECT key, value FROM settings").all()) {
    if (key in s) { try { s[key] = JSON.parse(value); } catch {} }
  }
  return (cache = s);
}
export function saveSettings(patch) {
  const put = db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  db.transaction(() => { for (const [k, v] of Object.entries(patch)) put.run(k, JSON.stringify(v)); })();
  cache = null;
  return getSettings();
}

/* ---------------- time helpers ---------------- */
export const now = () => Date.now();
// Iraq is UTC+3 all year (no daylight saving), so a fixed offset gives the local day.
export const dayOf = (ms) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10);
