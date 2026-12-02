// Live weather for the place the player flies over: MET Norway's free locationforecast API
// (CC BY 4.0, commercial use allowed; it asks for an identifying User-Agent and for caching).
// The browser only talks to our server, so the page's CSP stays 'self'.
import { config } from "./config.js";

const cache = new Map();          // "lat,lng" rounded to 0.1° (~10 km) -> { at, data }
const TTL = 20 * 60e3, MAX = 3000;
const UA = `AsmaniKurdistan/1.0 ${config.origin}`;

// MET symbol codes -> the few kinds the game draws
export function kindOf(symbol) {
  const s = String(symbol || "");
  if (s.includes("thunder")) return "thunder";
  if (s.includes("sleet")) return "sleet";
  if (s.includes("snow")) return "snow";
  if (s.includes("rain")) return "rain";
  if (s.startsWith("fog")) return "fog";
  if (s.startsWith("cloudy")) return "cloudy";
  if (s.startsWith("partlycloudy")) return "partly";
  if (s.startsWith("fair")) return "fair";
  return "clear";
}

function fromMet(json) {
  const ts = json && json.properties && json.properties.timeseries;
  if (!Array.isArray(ts) || !ts.length) throw new Error("no timeseries");
  const now = Date.now();
  const cur = ts.find(t => Date.parse(t.time) + 3600e3 > now) || ts[0];
  const d = cur.data.instant.details || {};
  const next = cur.data.next_1_hours || cur.data.next_6_hours || {};
  const symbol = next.summary && next.summary.symbol_code;
  const kind = kindOf(symbol);
  return {
    temp: Number(d.air_temperature) || 0,
    cloud: Number(d.cloud_area_fraction) || 0,
    fog: Number(d.fog_area_fraction) || (kind === "fog" ? 80 : 0),
    humidity: Number(d.relative_humidity) || 0,
    windSpeed: Number(d.wind_speed) || 0,
    windFrom: Number(d.wind_from_direction) || 0,
    precip: Number(next.details && next.details.precipitation_amount) || 0,
    symbol: symbol || "", kind, source: "MET Norway",
  };
}

const MOCK = { temp: 12, cloud: 85, fog: 0, humidity: 80, windSpeed: 6, windFrom: 270, precip: 1.2, symbol: "rain", kind: "rain", source: "MET Norway" };

export async function weatherAt(lat, lng) {
  const la = Math.round(lat * 10) / 10, lo = Math.round(lng * 10) / 10;
  const key = `${la},${lo}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  let data;
  if (config.mock.weather || (config.mock.google && !config.mapsKey)) data = MOCK;
  else {
    const res = await fetch(`https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${la}&lon=${lo}`, {
      headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error("met " + res.status);
    data = fromMet(await res.json());
  }
  if (cache.size >= MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), data });
  return data;
}
