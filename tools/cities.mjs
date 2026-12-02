// Builds server/geo/places.tsv.gz (world cities for search, map names and "where am I") from GeoNames.
//   1. get cities1000.txt: https://download.geonames.org/export/dump/cities1000.zip
//      (or the same file inside the npm package cities-1000-structured, dist/cities1000.txt)
//   2. node tools/cities.mjs path/to/cities1000.txt
// Data: GeoNames.org, CC BY 4.0 (credited in docs/credits.md and in the game's credits line).
// Kept: every place with 5,000+ people worldwide, 1,000+ around Kurdistan, and all capitals.
// Display name: a Kurdish spelling when GeoNames has one, else the Persian/Arabic spelling turned into
// Kurdish letters, else the Latin name. The hand-checked names in src/template.html (MAP_NAMES) win.
// Country names in Sorani come from Unicode CLDR (Node's Intl), with a few everyday forms below.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = process.argv[2];
if (!src) { console.error("usage: node tools/cities.mjs path/to/cities1000.txt"); process.exit(1); }

const KURD_BOX = { w: 36, e: 50, s: 31.5, n: 41 };
const inKurdBox = (lat, lng) => lng >= KURD_BOX.w && lng <= KURD_BOX.e && lat >= KURD_BOX.s && lat <= KURD_BOX.n;

const COUNTRY_FIX = {
  US: "ئەمریکا", GB: "بەریتانیا", AE: "ئیمارات", KR: "کۆریای باشوور", KP: "کۆریای باکوور", CD: "کۆنگۆ کینشاسا",
  CG: "کۆنگۆ", NL: "هۆڵەندا", CZ: "چیک", PS: "فەلەستین", VA: "ڤاتیکان", HK: "هۆنگ کۆنگ", MO: "ماکاو",
};
const cldr = new Intl.DisplayNames(["ckb"], { type: "region" });
const countryName = (cc) => {
  if (COUNTRY_FIX[cc]) return COUNTRY_FIX[cc];
  let n = ""; try { n = cldr.of(cc) || ""; } catch {}
  return (n && n !== cc ? n : cc).replace(/ھ/g, "ه");
};

const ARABIC = /[؀-ۿ]/;
const FOREIGN = /[ىېۇۈۋٹڈڑںےۓہۃښږځڅټډړګڼھ]/; // Uyghur, Urdu, Pashto letters
const KURDISH = /[ێڵڕۆەڤ]/;               // ێ ڵ ڕ ۆ ە ڤ
const PERSIAN = /[پچژگکی]/;               // پ چ ژ گ ک ی
const ADMIN = /^(محافظة|مدينة|مقاطعة|ولاية|بلدية|ناحية|قضاء|استان|شهرستان|بخش|شارۆچکەی|شاری|پارێزگای|قەزای|ناحیەی)\s|[،,()0-9\/]/;
const toKurdish = (s) => s.normalize("NFC").replace(/[ً-ٰٟـ]/g, "")
  .replace(/[أإ]/g, "ا").replace(/ي/g, "ی").replace(/ى/g, "ی").replace(/ك/g, "ک").replace(/ة/g, "ە").replace(/ھ/g, "ه").replace(/\s+/g, " ").trim();

function pickName(alts) {
  let best = null, bestScore = -1;
  for (const a of alts) {
    if (!ARABIC.test(a) || FOREIGN.test(a) || ADMIN.test(a) || a.length > 28 || /[a-z]/i.test(a)) continue;
    let s = KURDISH.test(a) ? 3 : PERSIAN.test(a) && !/[يك]/.test(a) ? 2 : 1;
    if (s > bestScore || (s === bestScore && a.length < best.length)) { best = a; bestScore = s; }
  }
  return best ? toKurdish(best) : null;
}

// the hand-checked Kurdish names already in the game
const tpl = fs.readFileSync(path.join(ROOT, "src", "template.html"), "utf8");
const mapNames = [...tpl.slice(tpl.indexOf("const MAP_NAMES"), tpl.indexOf("const NAME_RANK")).matchAll(/\["([^"]+)", (-?[\d.]+), (-?[\d.]+), (\d+), (\d)/g)]
  .map(m => ({ name: m[1], lng: +m[2], lat: +m[3] }));
const km = (a, lat, lng) => Math.hypot((a.lat - lat) * 110.5, (a.lng - lng) * 111.3 * Math.cos(lat * Math.PI / 180));


const rows = [];
for (const line of fs.readFileSync(src, "utf8").split("\n")) {
  const f = line.split("\t");
  if (f.length < 19 || f[6] !== "P") continue;
  const [id, name, ascii, altRaw, latS, lngS] = f, code = f[7], cc = f[8], pop = +f[14] || 0;
  const lat = +latS, lng = +lngS;
  const elev = f[15] !== "" ? +f[15] : (+f[16] > -500 ? +f[16] : 0);
  const capital = code === "PPLC" || code === "PPLA";
  if (!(pop >= 5000 || capital || (pop >= 1000 && inKurdBox(lat, lng)))) continue;
  if (/^PPL(H|Q|W|CH)$/.test(code)) continue;                 // historical, abandoned, destroyed
  const alts = altRaw ? altRaw.split(",") : [];
  let ku = pickName(alts);
  // what people may type: the Latin name(s) and the Arabic-script spellings
  const keys = new Set([name, ascii]);
  for (const a of alts) {
    if (a.length > 30 || /^[A-Z]{3}$/.test(a)) continue;
    if (ARABIC.test(a) && !FOREIGN.test(a)) keys.add(a);
    else if (pop >= 300000 && /^[\p{Script=Latin}\s'’.-]+$/u.test(a) && keys.size < 10) keys.add(a);
  }
  if (ku) keys.add(ku);
  const rank = code === "PPLC" || pop >= 1000000 ? 1 : pop >= 100000 || code === "PPLA" ? 2 : 3;
  const seen = new Set(), uniq = [...keys].filter(k => { const f = k.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f'’.\s-]/g, ""); if (seen.has(f)) return false; seen.add(f); return true; });
  rows.push([id, ku || name, name, cc, lat.toFixed(4), lng.toFixed(4), Math.round(elev), pop, rank, uniq.join("|")]);
}
// each hand-checked name goes to the nearest GeoNames place within 3 km (closest pairs first, one each)
const pairs = [];
for (const m of mapNames) for (const r of rows) {
  if (Math.abs(r[4] - m.lat) > 0.05) continue;
  const d = km(m, +r[4], +r[5]); if (d < 3) pairs.push([d, m, r]);
}
const usedM = new Set(), usedR = new Set();
for (const [, m, r] of pairs.sort((a, b) => a[0] - b[0])) {
  if (usedM.has(m) || usedR.has(r)) continue;
  usedM.add(m); usedR.add(r);
  r[1] = m.name; if (!r[9].split("|").includes(m.name)) r[9] += "|" + m.name;
}
rows.sort((a, b) => b[7] - a[7]);
const countries = {};
for (const r of rows) if (!countries[r[3]]) countries[r[3]] = countryName(r[3]);

const out = path.join(ROOT, "server", "geo");
fs.mkdirSync(out, { recursive: true });
const tsv = "# GeoNames.org cities (CC BY 4.0), built by tools/cities.mjs\n# id\tname\tlatin\tcc\tlat\tlng\televation_m\tpopulation\trank\tsearch keys\n" +
  rows.map(r => r.map(v => String(v).replace(/[\t\n]/g, " ")).join("\t")).join("\n") + "\n";
fs.writeFileSync(path.join(out, "places.tsv.gz"), zlib.gzipSync(tsv, { level: 9 }));
fs.writeFileSync(path.join(out, "countries.json"), JSON.stringify(countries, null, 0) + "\n");
const withKu = rows.filter(r => r[1] !== r[2]).length;
console.log(`${rows.length} places (${withKu} with an Arabic-script name), ${Object.keys(countries).length} countries -> server/geo/`);
