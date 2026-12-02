// The live video of the official channels of the two holy mosques (Saudi Quran TV from Masjid al-Haram,
// Saudi Sunnah TV from the Prophet's Mosque). YouTube's "embed/live_stream?channel=" player no longer
// plays, so the server looks up each channel's current live video (from its /live page, see videoFromPage)
// and caches it; the game embeds that video. A channel that is not live gives null.
import { config } from "./config.js";

export const TV_CHANNELS = { makkah: "UCos52azQNBgW63_9uDJoPDA", madinah: "UCROKYPep-UuODNwyipe6JMw" };
const cache = new Map();            // place -> { at, video }
const TTL = 15 * 60e3, MISS_TTL = 2 * 60e3;
const pending = new Map();          // one lookup at a time per channel

async function lookup(channel) {
  const res = await fetch(`https://www.youtube.com/channel/${channel}/live`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
      "Accept-Language": "en", Cookie: "SOCS=CAI; CONSENT=YES+1",          // skip the EU consent page
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error("youtube " + res.status);
  return videoFromPage(await res.text());
}

// The live video id from a channel's /live page. Normally the canonical link carries it, but to a server
// YouTube often answers with its bot-check variant of the page, which has no canonical watch link (seen on
// the VPS); the same id is still in the player data as "currentVideoEndpoint" -> "watchEndpoint" -> "videoId".
export function videoFromPage(html) {
  if (typeof html !== "string" || !/"isLive(?:Now)?":true/.test(html)) return null;
  const canon = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/);
  if (canon) return canon[1];
  const cur = html.match(/"currentVideoEndpoint":\{[^]{0,1500}?"watchEndpoint":\{"videoId":"([\w-]{11})"/);
  return cur ? cur[1] : null;
}

export async function liveVideo(place) {
  const channel = TV_CHANNELS[place];
  if (!channel) return undefined;
  const hit = cache.get(place);
  if (hit && Date.now() - hit.at < (hit.video ? TTL : MISS_TTL)) return hit.video;
  if (config.mock.media) return "mockLive001";
  if (!pending.has(place)) {
    pending.set(place, lookup(channel)
      .then((video) => { cache.set(place, { at: Date.now(), video }); return video; })
      .finally(() => pending.delete(place)));
  }
  return pending.get(place);
}
