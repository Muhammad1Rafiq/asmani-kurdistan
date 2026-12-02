// Entry point: start the HTTP server and the small background jobs.
import { config } from "./config.js";
import { db, now } from "./db.js";
import { buildApp } from "./app.js";
import { reconcile } from "./routes-pay.js";

const app = await buildApp();

// Payments whose webhook never arrived: ask Wayl again for two days.
async function recheckPayments() {
  const rows = db.prepare("SELECT ref FROM payments WHERE status = 'created' AND created_at > ? AND (checked_at IS NULL OR checked_at < ?) LIMIT 50")
    .all(now() - 48 * 3600e3, now() - 2 * 60e3);
  for (const r of rows) await reconcile(r.ref, app.log);
}
function cleanup() {
  const t = now();
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(t);
  db.prepare("DELETE FROM admin_sessions WHERE expires_at < ?").run(t);
  // devices that never signed in and left (mostly bots/crawlers, which get a new device on every request)
  db.prepare(`DELETE FROM devices WHERE user_id IS NULL AND bonus_user_id IS NULL AND last_seen < ?
              AND NOT EXISTS (SELECT 1 FROM tile_sessions ts WHERE ts.device_id = devices.id)`).run(t - 2 * 86400e3);
  // the tileset JSON is only needed while the Google session is alive
  db.prepare("UPDATE tile_sessions SET json = '' WHERE created_at < ? AND json != ''").run(t - 24 * 3600e3);
}
setInterval(() => recheckPayments().catch(e => app.log.error(e)), 3 * 60e3).unref();
setInterval(() => { try { cleanup(); } catch (e) { app.log.error(e); } }, 60 * 60e3).unref();
cleanup();

const mocks = Object.entries(config.mock).filter(([, v]) => v).map(([k]) => k);
if (mocks.length) console.warn(`DEV MOCKS ON: ${mocks.join(", ")} — never use this in production`);

await app.listen({ port: config.port, host: config.host });
console.log(`Asmani Kurdistan server on ${config.origin} (port ${config.port}, Wayl ${config.waylEnv})`);

// a stray rejected promise must not take every player offline; log it and carry on
process.on("unhandledRejection", (err) => app.log.error({ err }, "unhandled rejection"));

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => { await app.close(); db.close(); process.exit(0); });
}
