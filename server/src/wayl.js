// Wayl payment links (https://wayl.io/docs). The merchant token never leaves the server.
//
// Safety rules:
//   * the amount always comes from our own package table, never from the browser;
//   * every link gets its own random webhook secret; the webhook is checked with HMAC-SHA256 over the raw body;
//   * even a correctly signed webhook is confirmed by asking Wayl for the link status before credit is added;
//   * crediting is idempotent (a payment can only move from "created" to "paid" once).
import crypto from "node:crypto";
import { config } from "./config.js";
import { safeEqual } from "./security.js";

const PAID = new Set(["Complete", "Delivered"]);
const FAILED = new Set(["Cancelled", "Rejected", "Returned"]);
export const isPaidStatus = (s) => PAID.has(s);
export const isFailedStatus = (s) => FAILED.has(s);

async function call(method, path, body) {
  const res = await fetch(`${config.waylApi}${path}`, {
    method,
    headers: { "X-WAYL-AUTHENTICATION": config.waylToken, "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  if (!res.ok) throw new Error(`Wayl ${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return json && json.data ? json.data : json;
}

export async function createLink({ ref, amount, label, webhookSecret }) {
  if (config.mock.wayl) return mock.create({ ref, amount, webhookSecret });
  const data = await call("POST", "/api/v1/links", {
    env: config.waylEnv,
    referenceId: ref,
    total: amount,
    currency: "IQD",
    customParameter: "",
    lineItem: [{ label, amount, type: "increase" }],
    webhookUrl: `${config.origin}/api/pay/webhook`,
    webhookSecret,
    redirectionUrl: `${config.origin}/?pay=${encodeURIComponent(ref)}`,
  });
  const url = String(data && data.url || "");
  if (!/^https:\/\//.test(url)) throw new Error("Wayl returned no checkout URL");
  return { id: String(data.id || ""), url, status: data.status };
}

export async function getLink(ref) {
  if (config.mock.wayl) return mock.get(ref);
  const d = await call("GET", `/api/v1/links/${encodeURIComponent(ref)}`);
  return { status: d.status, total: Number(d.total), paymentMethod: d.paymentMethod || null, commission: Number(d.commission || 0) };
}

export function verifySignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const want = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqual(String(header).trim().toLowerCase(), want);
}

/* ---------------- development stand-in (DEV_MOCK_WAYL=1, never in production) ---------------- */
const links = new Map();
export const mock = {
  create({ ref, amount, webhookSecret }) {
    links.set(ref, { status: "Created", total: amount, webhookSecret });
    return { id: "mock-" + ref, url: `${config.origin}/dev/wayl/${encodeURIComponent(ref)}`, status: "Created" };
  },
  get(ref) {
    const l = links.get(ref);
    if (!l) throw new Error("Wayl 404");
    return { status: l.status, total: l.total, paymentMethod: l.status === "Complete" ? "Card" : null, commission: Math.round(l.total * 0.02) };
  },
  // marks the link paid and delivers a signed webhook like Wayl would
  async pay(ref, ok = true) {
    const l = links.get(ref); if (!l) return false;
    l.status = ok ? "Complete" : "Cancelled";
    const body = JSON.stringify({ verb: "POST", event: "order.updated", referenceId: ref, paymentStatus: l.status, total: String(l.total) });
    const sig = crypto.createHmac("sha256", l.webhookSecret).update(body).digest("hex");
    await fetch(`http://127.0.0.1:${config.port}/api/pay/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "x-wayl-signature-256": sig }, body });
    return true;
  },
};
