// One-click Facebook connect. No database. Needs Node 18+ and express.
// Used by server.js
import express from "express";
import crypto from "node:crypto";
const router = express.Router();

const { FB_APP_ID, FB_APP_SECRET, FB_CONFIG_ID, BACKEND_URL, FRONTEND_URL, SESSION_SECRET } = process.env;
const V = process.env.META_API_VERSION || "v27.0";
const GRAPH = `https://graph.facebook.com/${V}`;
const clean = (u) => (u || "").replace(/\/+$/, "");
const redirectUri = `${clean(BACKEND_URL)}/api/connect/callback`;
const key = crypto.createHash("sha256").update(SESSION_SECRET || "").digest();

// Encrypt data so the browser can hold it without being able to read it
function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}
function open(text) {
  const b = Buffer.from(String(text || ""), "base64url");
  const d = crypto.createDecipheriv("aes-256-gcm", key, b.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(b.subarray(12, 28));
  const obj = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]));
  if (obj.exp < Date.now()) throw new Error("expired");
  return obj;
}
async function graph(url, options) {
  const data = await (await fetch(url, options)).json();
  if (data.error) throw new Error(data.error.message);
  return data;
}

router.use("/api/connect", (req, res, next) => {
  if (!FB_APP_ID || !FB_APP_SECRET || !FB_CONFIG_ID || !BACKEND_URL || !FRONTEND_URL || !SESSION_SECRET) {
    return res.status(500).json({ error: "Facebook connect is not set up on the server." });
  }
  next();
});

router.get("/api/connect/start", (req, res) => {
  const state = seal({ nonce: String(req.query.nonce || ""), exp: Date.now() + 10 * 60e3 });
  const q = new URLSearchParams({ client_id: FB_APP_ID, redirect_uri: redirectUri, state, config_id: FB_CONFIG_ID, response_type: "code" });
  res.redirect(`https://www.facebook.com/${V}/dialog/oauth?${q}`);
});

router.get("/api/connect/callback", async (req, res) => {
  const back = (params) => res.redirect(`${clean(FRONTEND_URL)}/connect.html#${new URLSearchParams(params)}`);
  try {
    const { nonce } = open(req.query.state);
    if (!req.query.code) return back({ error: "Connection was cancelled." });
    const app = { client_id: FB_APP_ID, client_secret: FB_APP_SECRET };
    const short = await graph(`${GRAPH}/oauth/access_token?` + new URLSearchParams({ ...app, redirect_uri: redirectUri, code: req.query.code }));
    const long = await graph(`${GRAPH}/oauth/access_token?` + new URLSearchParams({ ...app, grant_type: "fb_exchange_token", fb_exchange_token: short.access_token }));
    const list = await graph(`${GRAPH}/me/accounts?` + new URLSearchParams({ fields: "id,name,access_token", limit: "30", access_token: long.access_token }));
    const pages = list.data.map((p) => ({ id: p.id, name: p.name, token: p.access_token }));
    if (!pages.length) return back({ error: "No Pages were shared. Connect again and select a Page." });
    back({ session: seal({ pages, exp: Date.now() + 55 * 24 * 3600e3 }), nonce });
  } catch (e) {
    console.error("Facebook connect:", e.message);
    back({ error: "Could not connect to Facebook. Please try again." });
  }
});

export function readSession(text) {
  if (!SESSION_SECRET) throw new Error("not set up");
  return open(text).pages.map((p) => ({ id: p.id, name: p.name, accessToken: p.token }));
}

export default router;
