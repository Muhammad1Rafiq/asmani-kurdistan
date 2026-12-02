// World radio search for the in-game radio: the free community directory radio-browser.info
// (no key; it asks for an identifying User-Agent). Our server asks it and caches the answer, so the
// page's connect-src stays 'self'. Only streams the browser can play as they are come back: https
// (an https page may not load http audio) and MP3/AAC/OGG, no HLS playlists.
import { config } from "./config.js";

const MIRRORS = ["https://de1.api.radio-browser.info", "https://de2.api.radio-browser.info", "https://all.api.radio-browser.info"];
const UA = `AsmaniKurdistan/1.0 ${config.origin}`;
const cache = new Map();            // lower-cased query -> { at, data }
const TTL = 30 * 60e3, MAX = 500, LIMIT = 40;
const CODECS = new Set(["MP3", "AAC", "AAC+", "OGG", "OPUS"]);
const HTTP_ONLY = /(^|\.)radiojar\.com$/i;   // answer https with a redirect to plain http, which an https page cannot play
const MOCK = [
  { id: "mock-1", name: "Mock Radio Kurdistan", country: "IQ", lang: "kurdish", url: "https://radio.example/mock.mp3", codec: "MP3", kbps: 128 },
  { id: "mock-2", name: "Mock Quran Radio", country: "SA", lang: "arabic", url: "https://radio.example/quran.mp3", codec: "AAC", kbps: 64 },
];

let mirror = 0;                     // the mirror that answered last is asked first
async function ask(params) {
  const qs = new URLSearchParams({ ...params, hidebroken: "true", is_https: "true", order: "clickcount", reverse: "true", limit: "100" });
  let last;
  for (let i = 0; i < MIRRORS.length; i++) {
    const m = (mirror + i) % MIRRORS.length;
    try {
      const res = await fetch(`${MIRRORS[m]}/json/stations/search?${qs}`, {
        headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) throw new Error("radio-browser " + res.status);
      const rows = await res.json();
      mirror = m;
      return Array.isArray(rows) ? rows : [];
    } catch (e) { last = e; }
  }
  throw last;
}

const clean = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
function pick(rows, out, seen) {
  for (const r of rows) {
    if (out.length >= LIMIT) return;
    const url = String(r.url_resolved || r.url || "").trim();
    const codec = String(r.codec || "").toUpperCase();
    if (!/^https:\/\/[^\s"'<>]+$/.test(url) || url.length > 400 || r.hls === 1 || !CODECS.has(codec) || seen.has(url)) continue;
    if (HTTP_ONLY.test(url.slice(8).split(/[/:?#]/)[0])) continue;
    seen.add(url);
    out.push({ id: clean(r.stationuuid, 40), name: clean(r.name, 80) || "—", country: clean(r.countrycode, 2).toUpperCase(),
               lang: clean(r.language, 40), url, codec, kbps: Math.max(0, Math.round(Number(r.bitrate) || 0)) });
  }
}

export async function searchRadio(q) {
  const key = q.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  let data;
  if (config.mock.media) data = MOCK;
  else {
    const out = [], seen = new Set();
    pick(await ask({ name: q }), out, seen);
    if (out.length < 12) pick(await ask({ tag: q.toLowerCase() }).catch(() => []), out, seen);   // "quran", "news", "kurdish"…
    data = out;
  }
  if (cache.size >= MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), data });
  return data;
}
