// World places (GeoNames cities, built by tools/cities.mjs into server/geo/): search by name in any
// spelling (Kurdish, Arabic, Persian, Latin) and the places inside one 1°×1° cell for the map names.
// Everything is in memory (~54k places); answers are public and cacheable, no account needed.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const GEO = process.env.GEO_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "geo");

// one spelling for search: case, Latin accents, Arabic/Kurdish letter variants, marks and spaces
export function fold(t) {
  return String(t).toLowerCase().normalize("NFD")
    .replace(/[̀-ًͯ-ٰٟـ​-‏\s'’‘`.,()\-_]/g, "")
    .replace(/ك/g, "ک").replace(/[يىېێ]/g, "ی").replace(/[ەةهھ]/g, "ه").replace(/ڕ/g, "ر").replace(/ڵ/g, "ل")
    .replace(/[ۆۇؤ]/g, "و").replace(/ڤ/g, "ف").replace(/[أإآٱ]/g, "ا").replace(/ئ/g, "ی");
}

let places = [], cells = new Map(), countries = {};
function load() {
  try {
    countries = JSON.parse(fs.readFileSync(path.join(GEO, "countries.json"), "utf8"));
    const text = zlib.gunzipSync(fs.readFileSync(path.join(GEO, "places.tsv.gz"))).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line || line[0] === "#") continue;
      const f = line.split("\t");
      const p = { name: f[1], latin: f[2], cc: f[3], lat: +f[4], lng: +f[5], elev: +f[6] || 0, pop: +f[7] || 0, rank: +f[8] || 3,
                  keys: [...new Set(f[9].split("|").map(fold).filter(Boolean))] };
      places.push(p);
      const k = cellKey(p.lng, p.lat);
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(p);
    }
  } catch (e) { console.warn("world places not loaded:", e.message); }
}
const cellKey = (lng, lat) => `${Math.floor(lng)},${Math.floor(lat)}`;
load();

const out = (p) => [p.name, p.latin, countries[p.cc] || p.cc, p.lng, p.lat, p.elev, p.rank];

// best matches first: exact name, then names starting with the text, then containing it; bigger places first
export function searchPlaces(q, limit = 30) {
  const k = fold(q);
  if (!k) return [];
  const hits = [];
  for (const p of places) {
    let s = 9;
    for (const key of p.keys) {
      if (key === k) { s = 0; break; }
      if (s > 1 && key.startsWith(k)) s = 1;
      else if (s > 2 && k.length >= 3 && key.includes(k)) s = 2;
    }
    if (s < 9) hits.push([s, p]);
  }
  hits.sort((a, b) => a[0] - b[0] || b[1].pop - a[1].pop);
  return hits.slice(0, limit).map(h => out(h[1]));
}

// the biggest places of one 1° cell (a city's label shows from far away, a village only up close)
export function cellPlaces(x, y, limit = 80) {
  const list = cells.get(`${x},${y}`) || [];
  return list.slice(0, limit).map(out);          // the file is sorted by population
}

export const placeCount = () => places.length;
