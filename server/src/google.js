// Google: the billable 3D Tiles root request, and "Sign in with Google" (OAuth 2.0 code flow + PKCE).
import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { config } from "./config.js";

const TILES = "https://tile.googleapis.com";

/* ---------------- Photorealistic 3D Tiles root ----------------
   Only the server makes the root request (the one Google bills). The child links it returns carry the
   session; we turn them into absolute Google URLs with the key, so the browser then streams the tiles
   straight from Google (tile requests inside a session are not billed). */
export async function fetchRoot() {
  // mock map only when no key is set: with DEV_MOCK_GOOGLE=1 and a real key (server/.env.local) the sign-in
  // stays fake but the map is Google's real one, for playing on your own computer
  if (config.mock.google && !config.mapsKey) {
    return rewriteRoot({
      asset: { version: "1.0" }, geometricError: 1e7,
      root: { boundingVolume: { box: [0, 0, 0, 7e6, 0, 0, 0, 7e6, 0, 0, 0, 7e6] }, geometricError: 1e7, refine: "REPLACE",
              children: [{ boundingVolume: { box: [0, 0, 0, 7e6, 0, 0, 0, 7e6, 0, 0, 0, 7e6] }, geometricError: 1e6,
                           content: { uri: "/v1/3dtiles/datasets/MOCK/files/root.json?session=MOCKSESSION" } }] },
    });
  }
  const res = await fetch(`${TILES}/v1/3dtiles/root.json?key=${encodeURIComponent(config.mapsKey)}`, {
    // the key is restricted to the website; send the site as referrer like a browser would
    headers: { Referer: config.mapsReferer || config.origin + "/" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300).replaceAll(config.mapsKey, "***");
    throw new Error(`Google root request failed: ${res.status} ${body}`);
  }
  return rewriteRoot(await res.json());
}

function rewriteRoot(json) {
  const fix = (node) => {
    if (Array.isArray(node)) { node.forEach(fix); return; }
    if (!node || typeof node !== "object") return;
    for (const k of ["uri", "url"]) {
      if (typeof node[k] === "string" && !/^data:/.test(node[k])) {
        const u = new URL(node[k], `${TILES}/v1/3dtiles/`);
        if (u.origin === TILES) { u.searchParams.set("key", config.mapsKey); node[k] = u.toString(); }
      }
    }
    for (const v of Object.values(node)) if (v && typeof v === "object") fix(v);
  };
  fix(json.root);
  return JSON.stringify(json);
}

/* ---------------- Sign in with Google ---------------- */
const JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const redirectUri = () => `${config.origin}/api/auth/google/callback`;

export function googleAuthStart() {
  const state = crypto.randomBytes(24).toString("base64url");
  const nonce = crypto.randomBytes(24).toString("base64url");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  if (config.mock.google) return { url: `/dev/google?state=${state}`, cookie: `${state}.${nonce}.${verifier}` };
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.search = new URLSearchParams({
    client_id: config.oauthClientId, redirect_uri: redirectUri(), response_type: "code",
    scope: "openid email profile", state, nonce, code_challenge: challenge, code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return { url: u.toString(), cookie: `${state}.${nonce}.${verifier}` };
}

// Returns { sub, email, emailVerified, name } after checking state, PKCE and the ID token signature.
export async function googleAuthFinish(query, cookieValue) {
  const [state, nonce, verifier] = String(cookieValue || "").split(".");
  if (!state || !query.state || query.state !== state) throw new Error("bad state");
  if (query.error || !query.code) throw new Error(String(query.error || "no code"));
  if (config.mock.google) {
    const email = String(query.email || "tester@gmail.com").toLowerCase().slice(0, 120);
    return { sub: "mock-" + email, email, emailVerified: true, name: String(query.name || "").slice(0, 80) };
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: String(query.code), client_id: config.oauthClientId, client_secret: config.oauthClientSecret,
      redirect_uri: redirectUri(), grant_type: "authorization_code", code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`token exchange failed: ${res.status}`);
  const { id_token } = await res.json();
  const { payload } = await jwtVerify(id_token, JWKS, {
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    audience: config.oauthClientId,
  });
  if (payload.nonce !== nonce) throw new Error("bad nonce");
  return {
    sub: String(payload.sub),
    email: payload.email ? String(payload.email).toLowerCase() : null,
    emailVerified: payload.email_verified === true,
    name: String(payload.name || "").slice(0, 80),
  };
}
