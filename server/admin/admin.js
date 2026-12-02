// Admin panel. Everything user-provided is put on the page with textContent only.
"use strict";
const $ = (id) => document.getElementById(id);
const fmt = (n, d = 0) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: 0 });
const when = (ms) => ms ? new Date(ms).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }) : "—";
const ago = (ms) => {
  if (!ms) return "—";
  const s = (Date.now() - ms) / 1000;
  if (s < 90) return "ئێستا";
  if (s < 3600) return `${Math.round(s / 60)} خولەک لەمەوبەر`;
  if (s < 86400) return `${Math.round(s / 3600)} کاتژمێر لەمەوبەر`;
  return `${Math.round(s / 86400)} ڕۆژ لەمەوبەر`;
};
const STATUS = { paid: "دراوە", created: "چاوەڕوان", failed: "سەرنەکەوتوو", active: "چالاک", banned: "ڕاگیراو" };
const KIND = { purchase: "کڕین", root: "سەشنی نەخشە", admin: "ئەدمین" };
const MODE = { anon_free: "بەخۆڕایی (میوان)", account_free: "بەخۆڕایی (ئەکاونت)", paid: "بە کریدیت" };

async function api(method, path, body) {
  try {
    const res = await fetch(path, { method, credentials: "same-origin", headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    let data = {}; try { data = await res.json(); } catch (e) {}
    if (res.status === 401 && path !== "/api/admin/login") showLogin();
    return { ok: res.ok, status: res.status, data, error: res.ok ? null : (data.error || "http_" + res.status) };
  } catch (e) { return { ok: false, status: 0, data: {}, error: "network" }; }
}
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v; else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const k of kids) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
const numEl = (n, d) => el("span", { class: "num", text: fmt(n, d) });
function toast(t) { const x = $("toast"); x.textContent = t; x.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => x.hidden = true, 3500); }
function msg(id, kind, text) { const m = $(id); m.className = "msg " + kind; m.textContent = text || ""; m.hidden = !text; }
function kv(dl, rows) {
  dl.replaceChildren();
  for (const [k, v] of rows) { dl.append(el("dt", { text: k }), el("dd", {}, v)); }
}

/* ---------- login ---------- */
function showLogin() { $("app").hidden = true; $("login").hidden = false; }
$("fLogin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const d = Object.fromEntries(new FormData(e.target));
  const r = await api("POST", "/api/admin/login", d);
  e.target.code.value = "";
  if (!r.ok) return msg("loginMsg", "err", r.error === "locked" ? "زۆر هەوڵی هەڵە. ٣٠ خولەکی تر هەوڵ بدەرەوە." : r.error === "rate_limited" ? "داواکاری زۆرە، کەمێک چاوەڕێ بکە." : "زانیارییەکان هەڵەن.");
  e.target.password.value = "";
  start();
});
$("btnLogout").addEventListener("click", async () => { await api("POST", "/api/admin/logout", {}); showLogin(); });

/* ---------- tabs ---------- */
const loaders = {};
let current = "dash";
document.querySelectorAll("#tabs button").forEach(b => b.addEventListener("click", () => openTab(b.dataset.tab)));
function openTab(t) {
  current = t;
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === t));
  document.querySelectorAll("main > section").forEach(s => { s.hidden = s.id !== "tab-" + t; });
  loaders[t] && loaders[t]();
}

/* ---------- dashboard ---------- */
let summary = null, series = "revenue";
loaders.dash = async () => {
  const r = await api("GET", "/api/admin/summary");
  if (!r.ok) return;
  summary = r.data; const m = summary.money, g = summary.google, u = summary.users, f = summary.flight;
  const k = (l, v, s, cls) => el("div", { class: "kpi " + (cls || "") }, el("span", { class: "l", text: l }), el("span", { class: "v" }, v), s ? el("span", { class: "s" }, s) : null);
  $("kpis").replaceChildren(
    k("ئێستا ئۆنلاین", numEl(summary.online.online), `کۆی سەردانکەران: ${fmt(summary.online.visitors)}`),
    k("بەکارهێنەران", numEl(u.total), `ئەمڕۆ +${fmt(u.today)} · ئەم هەفتەیە +${fmt(u.week)}`),
    k("پارەی وەرگیراو (دینار)", numEl(m.revenue), `ئەمڕۆ: ${fmt(m.revenueToday)} · ${fmt(m.payments)} پارەدان · ${fmt(u.payers)} کڕیار`),
    k("قازانجی ڕاستەقینە (دینار)", numEl(m.profitRealized), "لەسەر ئەو کریدیتەی بەکارهاتووە", m.profitRealized >= 0 ? "good" : "warn"),
    k("پارەی دەست (دینار)", numEl(m.cashNet), "وەرگیراو − Wayl − هەموو تێچووی گووگڵ", m.cashNet >= 0 ? "good" : "warn"),
    k("تێچووی گووگڵ (دینار)", numEl(m.googleCost), `بەخۆڕاییەکان: ${fmt(m.googleCostFree)}`),
    k("سەشنی گووگڵ ئەمڕۆ", numEl(g.rootsToday), `سنوور: ${fmt(g.dailyCap)} · ئەم مانگە: ${fmt(g.rootsMonth)}`, g.rootsToday > g.dailyCap * 0.8 ? "warn" : ""),
    k("داوای تایل لە خولەکێکدا", numEl(summary.tiles.lastMinute), `سنووری گووگڵ: ${fmt(summary.tiles.quota)} · زۆرترینی ئەمڕۆ: ${fmt(summary.tiles.peakToday)}`,
      Math.max(summary.tiles.lastMinute, summary.tiles.peakToday) > summary.tiles.quota * 0.8 ? "warn" : ""),
    k("کاتژمێری فڕین", numEl(f.hours, 1), `ئەمڕۆ: ${fmt(f.todayHours, 1)} · بە کریدیت: ${fmt(f.paidHours, 1)}`),
  );
  kv($("moneyKv"), [
    ["کۆی پارەی وەرگیراو", el("span", {}, numEl(m.revenue), " دینار")],
    ["کۆمیشنی Wayl", el("span", {}, numEl(m.commission), " دینار")],
    ["کریدیتی فرۆشراو", el("span", {}, numEl(m.creditSold), " (بە بۆنەسەوە)")],
    ["کریدیتی ئەدمین", numEl(m.creditAdjusted)],
    ["کریدیتی بەکارهاتوو", numEl(m.consumed)],
    ["کریدیتی ماوە لای بەکارهێنەران", el("span", {}, numEl(m.outstanding), el("span", { class: "dim", text: " (قەرزی تۆیە بۆیان)" }))],
    ["تێچووی گووگڵی بەکارهێنەرانی پارەدەر", numEl(m.googleCostPaid)],
    ["تێچووی گووگڵی بەخۆڕاییەکان", numEl(m.googleCostFree)],
  ]);
  const p = summary.pricing;
  kv($("googleKv"), [
    ["کۆی سەشنی گووگڵ", numEl(g.rootsTotal)],
    ["ئەم مانگە", el("span", {}, numEl(g.rootsMonth), el("span", { class: "dim", text: ` (${fmt(g.freeMonthly)} ی یەکەم لە گووگڵ بەخۆڕاییە)` }))],
    ["سنووری ڕۆژانەی تۆ / گووگڵ", el("span", { class: "ltr" }, numEl(g.dailyCap), " / ", numEl(g.googleDailyLimit))],
    ["ئێستا لە ئاسماندان", numEl(summary.tiles.flying)],
    ["تێکڕای داوای تایلی یەک یاریزان", el("span", {}, numEl(summary.tiles.avgPerPlayer), " لە خولەکێکدا")],
    ["بەشی هەر یاریزانێک ئێستا", el("span", {}, numEl(summary.tiles.budget), " تایل لە خولەکێکدا")],
    ["تێچووی یەک سەشن", el("span", {}, numEl(p.sessionCost, 2), " دینار")],
    ["نرخی یەک سەشن بۆ بەکارهێنەر", el("span", {}, numEl(p.sessionPrice, 2), ` دینار (×${fmt(p.multiplier, 3)})`)],
    ...p.packages.map(x => [`پاکێجی ${fmt(x.amount)}`, el("span", {}, "کریدیت ", numEl(x.credit), " ≈ ", numEl(x.hours, 0), " کاتژمێر")]),
  ]);
  const h = summary.tiles.history, perMin = (n) => el("span", {}, numEl(n), " تایل لە خولەکێکدا");
  // how many players fit under the part of Google's quota we use, if everyone asks for the average
  const fits = (avg) => avg ? Math.floor(summary.tiles.quota * summary.tiles.usePct / 100 / avg) : null;
  kv($("tilesKv"), [
    ["تێکڕای یاریزانێک ئەمڕۆ", perMin(h.today.avg)],
    ["زۆرترینی یەک یاریزان ئەمڕۆ", perMin(h.today.peak)],
    ["یاریزانانی ئەمڕۆ", el("span", {}, numEl(h.today.players), " · ", numEl(h.today.hours, 1), " کاتژمێر فڕین")],
    ["تێکڕای یاریزانێک (٣٠ ڕۆژ)", perMin(h.month.avg)],
    ["زۆرترینی یەک یاریزان (٣٠ ڕۆژ)", perMin(h.month.peak)],
    ["کۆی تایلی داواکراو (٣٠ ڕۆژ)", numEl(h.month.tiles)],
    ["زۆرترینی هەمووان پێکەوە", h.allPeak ? el("span", {}, numEl(h.allPeak.peak), " لە خولەکێکدا · ", el("span", { class: "num", text: h.allPeak.day }), " · ", numEl(h.allPeak.flying), " یاریزان") : "—"],
    ["بەم تێکڕایە چەند یاریزان پێکەوە جێیان دەبێتەوە", fits(h.month.avg || h.today.avg) == null ? "—"
      : el("span", {}, "نزیکەی ", numEl(fits(h.month.avg || h.today.avg)), el("span", { class: "dim", text: ` (${fmt(summary.tiles.usePct)}٪ ی ${fmt(summary.tiles.quota)})` }))],
  ]);
  const tb = $("tileTop").tBodies[0];
  tb.replaceChildren(el("tr", {}, ...["یاریزان", "تێکڕا/خولەک", "زۆرترین/خولەک", "فڕین"].map(x => el("th", { text: x }))));
  if (!h.top.length) tb.append(el("tr", {}, el("td", { class: "dim", text: "هێشتا هیچ" })));
  for (const x of h.top) tb.append(el("tr", { class: x.id ? "click" : "", onclick: () => x.id && openUser(x.id) },
    el("td", {}, el("b", { text: x.id ? (x.name || x.nick || x.email || "#" + x.id) : "میوان" }), x.nick ? el("span", { class: "sub ltr", text: "@" + x.nick }) : null),
    el("td", {}, numEl(x.avg)), el("td", {}, numEl(x.peak)), el("td", {}, numEl(x.hours, 1), " ک")));
  drawChart();
};
document.querySelectorAll("#seriesSeg button").forEach(b => b.addEventListener("click", () => {
  series = b.dataset.s;
  document.querySelectorAll("#seriesSeg button").forEach(x => x.classList.toggle("on", x === b));
  drawChart();
}));
function drawChart() {
  if (!summary) return;
  const pts = summary.series.map(d => ({ day: d.day, v: series === "seconds" ? d.seconds / 3600 : d[series] }));
  const max = Math.max(1, ...pts.map(p => p.v));
  const c = $("chart"); c.replaceChildren(el("span", { class: "max num", text: fmt(max, series === "seconds" ? 1 : 0) }));
  for (const p of pts) {
    const b = el("div", { class: "bar" + (p.v ? "" : " zero"), title: `${p.day}: ${fmt(p.v, series === "seconds" ? 1 : 0)}` });
    b.style.height = Math.max(2, (p.v / max) * 100) + "%";
    c.append(b);
  }
}

/* ---------- users ---------- */
let uOffset = 0, uTotal = 0, searchT = 0;
loaders.users = async () => {
  const q = encodeURIComponent($("uSearch").value.trim());
  const r = await api("GET", `/api/admin/users?q=${q}&sort=${$("uSort").value}&offset=${uOffset}`);
  if (!r.ok) return;
  uTotal = r.data.total;
  $("uCount").textContent = `${fmt(uTotal)} بەکارهێنەر`;
  const tb = $("uTable").tBodies[0]; tb.replaceChildren();
  for (const u of r.data.users) {
    tb.append(el("tr", { onclick: () => openUser(u.id) },
      el("td", {}, numEl(u.id)),
      el("td", {}, el("b", { text: u.name || "—" }), el("span", { class: "sub ltr", text: (u.email || "—") + (u.nick ? " · @" + u.nick : "") })),
      el("td", {}, numEl(u.paid)),
      el("td", {}, numEl(u.balance)),
      el("td", {}, numEl(u.hours, 1), " ک"),
      el("td", {}, numEl(u.roots)),
      el("td", {}, u.tileAvg == null ? "—" : numEl(u.tileAvg)),
      el("td", {}, numEl(u.googleCost, 1)),
      el("td", { text: ago(u.lastSeen) }),
      el("td", { class: "st-" + u.status, text: STATUS[u.status] || u.status }),
    ));
  }
  $("uPrev").disabled = uOffset === 0; $("uNext").disabled = uOffset + 50 >= uTotal;
};
$("uSearch").addEventListener("input", () => { clearTimeout(searchT); searchT = setTimeout(() => { uOffset = 0; loaders.users(); }, 300); });
$("uSort").addEventListener("change", () => { uOffset = 0; loaders.users(); });
$("uPrev").addEventListener("click", () => { uOffset = Math.max(0, uOffset - 50); loaders.users(); });
$("uNext").addEventListener("click", () => { uOffset += 50; loaders.users(); });

let openId = null;
async function openUser(id) {
  openId = id;
  const r = await api("GET", `/api/admin/users/${id}`);
  if (!r.ok) return toast("نەدۆزرایەوە");
  const { user: u, payments, ledger, usage, social, tiles } = r.data;
  $("dTitle").textContent = `#${u.id} · ${u.name || u.email || ""}`;
  kv($("dInfo"), [
    ["ئیمەیڵ", el("span", { class: "ltr", text: u.email || "—" })],
    ["نازناو", el("span", { text: u.nick || "—" })],
    ["لۆگۆی فڕۆکە", u.logo ? el("span", {}, el("img", { src: `/api/logo/${u.logo}`, class: "logoThumb", alt: "" }), " ",
      el("button", { class: "btn small", text: "سڕینەوە", onclick: async () => {
        if (!confirm("لۆگۆکەی ئەم یاریزانە بسڕدرێتەوە؟ لای هەمووان لۆگۆی ئاسایی دەردەکەوێت.")) return;
        const r = await api("POST", `/api/admin/users/${u.id}/logo-clear`, {});
        if (r.ok) { toast("کرا"); openUser(u.id); }
      } })) : el("span", { class: "dim", text: "لۆگۆی ئاسایی" })],
    ["چوونەژوورەوە", u.google ? "Google" : (u.verified ? "ئیمەیڵ (پشتڕاستکراوە)" : "ئیمەیڵ (پشتڕاستنەکراوە)")],
    ["دۆخ", el("span", { class: "st-" + u.status, text: STATUS[u.status] })],
    ["تۆمارکراو", when(u.createdAt)], ["دوایین سەردان", ago(u.lastSeen)],
    ["کۆی پارەدان", el("span", {}, numEl(u.paid), " دینار")],
    ["کریدیتی ماوە", numEl(u.balance, 1)],
    ["خولەکی بەخۆڕایی ماوە", numEl(u.freeLeft / 60, 1)],
    ["کۆی فڕین", el("span", {}, numEl(u.hours, 2), " کاتژمێر")],
    ["هاوڕێکان / بلۆککراو لەلایەن", social ? el("span", { class: "ltr" }, numEl(social.friends), " / ", numEl(social.blockedBy)) : "—"],
    ["خێرایی کراوە", el("span", {}, numEl(u.speed), " کم/کاتژمێر")],
    ["تایل لە خولەکێکدا: تێکڕا / زۆرترین", u.tileAvg == null ? "—" : el("span", { class: "ltr" }, numEl(u.tileAvg), " / ", numEl(u.tilePeak))],
    ["سەشنی گووگڵ / تێچوو", el("span", {}, el("span", { class: "ltr" }, numEl(u.roots), " / ", numEl(u.googleCost, 1)), " دینار")],
  ]);
  $("btnBan").textContent = u.status === "banned" ? "لابردنی ڕاگرتن" : "ڕاگرتنی ئەکاونت";
  $("btnBan").dataset.next = u.status === "banned" ? "active" : "banned";
  const fill = (id, head, rows) => {
    const tb = $(id).tBodies[0]; tb.replaceChildren(el("tr", {}, ...head.map(h => el("th", { text: h }))));
    if (!rows.length) tb.append(el("tr", {}, el("td", { class: "dim", text: "هیچ" })));
    rows.forEach(r => tb.append(el("tr", {}, ...r.map(c => el("td", {}, c)))));
  };
  fill("dPays", ["کات", "بڕ", "کریدیت", "دۆخ", "Wayl", "ژمارە"], payments.map(p => [when(p.created_at), numEl(p.amount), numEl(p.credit), el("span", { class: "st-" + p.status, text: STATUS[p.status] }), p.wayl_status || "", el("span", { class: "num", text: p.ref })]));
  fill("dLedger", ["کات", "جۆر", "گۆڕان", "دوای", "تێبینی"], ledger.map(l => [when(l.createdAt), KIND[l.kind] || l.kind, numEl(l.delta, 2), numEl(l.balance, 2), l.note || ""]));
  fill("dUsage", ["ڕۆژ", "جۆر", "خولەک", "کریدیتی بەکارهاتوو"], usage.map(x => [el("span", { class: "num", text: x.day }), MODE[x.mode] || x.mode, numEl(x.minutes, 1), numEl(x.charged, 1)]));
  fill("dTiles", ["ڕۆژ", "خولەکی فڕین", "تایل", "تێکڕا/خولەک", "زۆرترین/خولەک"], (tiles || []).map(x => [el("span", { class: "num", text: x.day }), numEl(x.minutes, 1), numEl(x.tiles), x.avg == null ? "—" : numEl(x.avg), numEl(x.peak)]));
  msg("dMsg", "", "");
  $("drawer").hidden = false;
}
$("dClose").addEventListener("click", () => { $("drawer").hidden = true; });
$("drawer").addEventListener("click", (e) => { if (e.target === $("drawer")) $("drawer").hidden = true; });
$("fCredit").addEventListener("submit", async (e) => {
  e.preventDefault();
  const d = Object.fromEntries(new FormData(e.target));
  if (!confirm(`${fmt(d.amount)} کریدیت ${Number(d.amount) > 0 ? "زیاد" : "کەم"} بکرێت؟`)) return;
  const r = await api("POST", `/api/admin/users/${openId}/credit`, { amount: Number(d.amount), note: d.note });
  if (!r.ok) return msg("dMsg", "err", r.error === "insufficient" ? "کریدیتی بەکارهێنەر بەش ناکات." : "هەڵە: " + r.error);
  e.target.reset(); toast("کرا"); openUser(openId); loaders.users();
});
$("fFree").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await api("POST", `/api/admin/users/${openId}/free`, { minutes: Number(e.target.minutes.value) });
  if (!r.ok) return msg("dMsg", "err", "هەڵە: " + r.error);
  e.target.reset(); toast("کرا"); openUser(openId);
});
$("btnBan").addEventListener("click", async () => {
  const next = $("btnBan").dataset.next;
  if (!confirm(next === "banned" ? "ئەم ئەکاونتە ڕابگیرێت؟" : "ڕاگرتنەکە لاببرێت؟")) return;
  const r = await api("POST", `/api/admin/users/${openId}/status`, { status: next });
  if (r.ok) { toast("کرا"); openUser(openId); loaders.users(); }
});

/* ---------- payments ---------- */
let pOffset = 0;
loaders.pays = async () => {
  const r = await api("GET", `/api/admin/payments?status=${$("pStatus").value}&offset=${pOffset}`);
  if (!r.ok) return;
  const tb = $("pTable").tBodies[0]; tb.replaceChildren();
  for (const p of r.data.payments) {
    const recheck = p.status === "created" ? el("button", { class: "btn small", text: "پشکنینەوە", onclick: async (e) => {
      e.target.disabled = true;
      const x = await api("POST", `/api/admin/payments/${p.ref}/recheck`, {});
      toast(x.ok ? `Wayl: ${x.data.wayl || "?"} → ${STATUS[x.data.status] || x.data.status}` : "هەڵە");
      loaders.pays();
    } }) : null;
    tb.append(el("tr", {},
      el("td", { text: when(p.paid_at || p.created_at) }),
      el("td", {}, el("b", { text: p.name || "—" }), el("span", { class: "sub ltr", text: p.email || "" })),
      el("td", {}, numEl(p.amount)), el("td", {}, numEl(p.credit)), el("td", {}, numEl(p.commission)),
      el("td", { text: p.payment_method || "—" }),
      el("td", {}, el("span", { class: "st-" + p.status, text: STATUS[p.status] }), el("span", { class: "sub", text: p.wayl_status || "" })),
      el("td", {}, el("span", { class: "num", text: p.ref })),
      el("td", {}, recheck),
    ));
  }
  $("pPrev").disabled = pOffset === 0; $("pNext").disabled = r.data.payments.length < 50;
};
$("pStatus").addEventListener("change", () => { pOffset = 0; loaders.pays(); });
$("pPrev").addEventListener("click", () => { pOffset = Math.max(0, pOffset - 50); loaders.pays(); });
$("pNext").addEventListener("click", () => { pOffset += 50; loaders.pays(); });

/* ---------- settings ---------- */
let settings = null;
loaders.settings = async () => {
  const r = await api("GET", "/api/admin/settings");
  if (!r.ok) return;
  settings = r.data.settings;
  const f = $("fSettings");
  for (const [k, v] of Object.entries(settings)) if (f.elements[k]) f.elements[k].value = Array.isArray(v) ? v.join(", ") : v;
  const rows = $("pkgRows"); rows.replaceChildren();
  settings.packages.forEach((p, i) => rows.append(el("div", { class: "pkgRow" },
    el("label", {}, `پاکێجی ${i + 1}: بڕ (دینار)`, el("input", { type: "number", min: "1000", step: "500", value: p.amount, "data-pkg": i, "data-k": "amount" })),
    el("label", {}, "کریدیتی زیاتر (٪)", el("input", { type: "number", min: "0", max: "100", step: "1", value: p.bonusPct, "data-pkg": i, "data-k": "bonusPct" })),
  )));
  preview();
};
async function preview() {
  const r = await api("GET", "/api/admin/summary");
  if (!r.ok) return;
  const p = r.data.pricing;
  $("pricePreview").replaceChildren(
    el("div", {}, "تێچووی یەک سەشن: ", numEl(p.sessionCost, 2), " دینار · نرخ بۆ بەکارهێنەر: ", numEl(p.sessionPrice, 2), " دینار"),
    ...p.packages.map(x => el("div", {}, `${fmt(x.amount)} دینار → کریدیت `, numEl(x.credit), " ≈ ", numEl(x.hours, 0), " کاتژمێر فڕین")),
  );
}
$("fSettings").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, body = {};
  for (const k of Object.keys(settings)) if (f.elements[k]) {
    const v = f.elements[k].value;
    body[k] = Array.isArray(settings[k]) ? v.split(/[\s,،]+/).filter(Boolean).map(Number) : Number(v);
  }
  body.packages = settings.packages.map((p, i) => ({
    id: p.id,
    amount: Number(f.querySelector(`[data-pkg="${i}"][data-k="amount"]`).value),
    bonusPct: Number(f.querySelector(`[data-pkg="${i}"][data-k="bonusPct"]`).value),
  }));
  const r = await api("POST", "/api/admin/settings", body);
  if (!r.ok) return msg("setMsg", "err", r.error === "bad_value" ? `بەهای "${r.data.field}" هەڵەیە.` : "هەڵە: " + r.error);
  settings = r.data.settings;
  msg("setMsg", "ok", "پاشەکەوت کرا.");
  preview();
});

/* ---------- audit ---------- */
const ACTION = { login: "چوونەژوورەوە", login_failed: "چوونەژوورەوەی هەڵە", credit: "گۆڕینی کریدیت", status: "گۆڕینی دۆخ", free_minutes: "خولەکی بەخۆڕایی", settings: "ڕێکخستن", recheck: "پشکنینەوەی پارەدان" };
loaders.audit = async () => {
  const r = await api("GET", "/api/admin/audit");
  if (!r.ok) return;
  const tb = $("aTable").tBodies[0]; tb.replaceChildren();
  for (const a of r.data.audit) tb.append(el("tr", {},
    el("td", { text: when(a.created_at) }), el("td", { text: a.username || "—" }), el("td", { text: ACTION[a.action] || a.action }),
    el("td", { text: a.target || "" }), el("td", {}, el("span", { class: "ltr", text: a.detail || "" }))));
};

/* ---------- start ---------- */
async function start() {
  const r = await api("GET", "/api/admin/me");
  if (!r.ok) return showLogin();
  $("login").hidden = true; $("app").hidden = false;
  const t = $("envTag");
  t.textContent = r.data.wayl === "live" ? "Wayl: ڕاستەقینە" : "Wayl: تاقیکردنەوە";
  t.className = "tag " + r.data.wayl;
  openTab(current);
}
setInterval(() => { if (!$("app").hidden && current === "dash" && !document.hidden) loaders.dash(); }, 30000);
start();
