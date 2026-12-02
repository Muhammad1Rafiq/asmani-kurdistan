// Command line tools for the server owner.
//   node src/cli.js admin-create <username>     create an admin (asks for a password, prints the 2FA QR code)
//   node src/cli.js admin-password <username>   change an admin password
//   node src/cli.js admin-2fa <username>        new authenticator secret (old phone stops working)
//   node src/cli.js admin-list
//   node src/cli.js backup                      consistent copy of the database into BACKUP_DIR (keeps 30)
//   node src/cli.js gen-secret                  random value for APP_SECRET
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import crypto from "node:crypto";
import QRCode from "qrcode";
import { config } from "./config.js";
import { db, now } from "./db.js";
import { hashPassword, newTotpSecret } from "./security.js";

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); };
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write("\n"); resolve(a); });
  });
}
async function askPassword() {
  const pw = await ask("Password (min 12 chars): ", true);
  if (pw.length < 12) throw new Error("Password too short (12+ characters).");
  if (await ask("Repeat password: ", true) !== pw) throw new Error("Passwords do not match.");
  return pw;
}
async function showTotp(username, secret) {
  const label = encodeURIComponent(`Asmani Kurdistan:${username}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent("Asmani Kurdistan")}&algorithm=SHA1&digits=6&period=30`;
  console.log("\nScan this with Google Authenticator / Microsoft Authenticator / Authy:\n");
  console.log(await QRCode.toString(uri, { type: "terminal", small: true }));
  console.log(`Or type this key by hand: ${secret}\n`);
}

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === "admin-create") {
    if (!arg || !/^[a-zA-Z0-9_.-]{3,32}$/.test(arg)) throw new Error("Usage: admin-create <username> (3–32 letters/digits)");
    if (db.prepare("SELECT 1 FROM admins WHERE username = ?").get(arg)) throw new Error("That admin already exists.");
    const hash = await hashPassword(await askPassword());
    const secret = newTotpSecret();
    db.prepare("INSERT INTO admins(username, password_hash, totp_secret, created_at) VALUES (?,?,?,?)").run(arg, hash, secret, now());
    await showTotp(arg, secret);
    console.log(`Admin "${arg}" created. Open ${config.origin}/admin to log in.`);
  } else if (cmd === "admin-password") {
    const a = db.prepare("SELECT id FROM admins WHERE username = ?").get(arg || "");
    if (!a) throw new Error("No such admin.");
    db.prepare("UPDATE admins SET password_hash = ?, failed_logins = 0, locked_until = 0 WHERE id = ?").run(await hashPassword(await askPassword()), a.id);
    db.prepare("DELETE FROM admin_sessions WHERE admin_id = ?").run(a.id);
    console.log("Password changed; all admin sessions were logged out.");
  } else if (cmd === "admin-2fa") {
    const a = db.prepare("SELECT id FROM admins WHERE username = ?").get(arg || "");
    if (!a) throw new Error("No such admin.");
    const secret = newTotpSecret();
    db.prepare("UPDATE admins SET totp_secret = ?, totp_last_step = 0 WHERE id = ?").run(secret, a.id);
    db.prepare("DELETE FROM admin_sessions WHERE admin_id = ?").run(a.id);
    await showTotp(arg, secret);
  } else if (cmd === "admin-list") {
    for (const a of db.prepare("SELECT username, created_at, last_login FROM admins").all())
      console.log(`${a.username}\tcreated ${new Date(a.created_at).toISOString()}\tlast login ${a.last_login ? new Date(a.last_login).toISOString() : "-"}`);
  } else if (cmd === "backup") {
    fs.mkdirSync(config.backupDir, { recursive: true });
    const file = path.join(config.backupDir, `asman-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
    await db.backup(file);
    const all = fs.readdirSync(config.backupDir).filter(f => /^asman-.*\.db$/.test(f)).sort();
    for (const f of all.slice(0, Math.max(0, all.length - 30))) fs.unlinkSync(path.join(config.backupDir, f));
    console.log(`Backup written: ${file}`);
  } else if (cmd === "gen-secret") {
    console.log(crypto.randomBytes(32).toString("hex"));
  } else {
    console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").filter(l => l.startsWith("//")).join("\n"));
  }
  process.exit(0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
