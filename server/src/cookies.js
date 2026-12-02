// Cookie names and options, kept apart from app.js so route modules can import them at load time.
import { config } from "./config.js";

// "__Host-" cookies are bound to this exact host, https only, path "/"
export const COOKIE = {
  device: config.secureCookies ? "__Host-did" : "did",
  session: config.secureCookies ? "__Host-sid" : "sid",
  admin: config.secureCookies ? "__Host-asid" : "asid",
  oauth: config.secureCookies ? "__Host-goauth" : "goauth",
  desktop: config.secureCookies ? "__Host-dsk" : "dsk",   // a desktop-app sign-in in progress (desktop.js)
};
// rate-limit key for per-player limits: the device cookie when there is one, else the IP
export const byDevice = (req) => "d:" + (req.cookies[COOKIE.device] || req.ip);
export const cookieOpts = (maxAgeSec, sameSite = "lax") =>
  ({ path: "/", httpOnly: true, secure: config.secureCookies, sameSite, maxAge: maxAgeSec });
