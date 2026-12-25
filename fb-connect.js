// One-click Facebook connect. No database. Needs Node 18+ and express.
// In server.js, ABOVE your other routes:  app.use(require("./fb-connect"));
const express = require("express");
const crypto = require("crypto");
const router = express.Router();

const { FB_APP_ID, FB_APP_SECRET, FB_CONFIG_ID, BACKEND_URL, FRONTEND_URL, SESSION_SECRET } = process.env;
const V = "v26.0";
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
  res.set("Access-Control-Allow-Origin", new URL(FRONTEND_URL).origin);
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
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
    const list = await graph(`${GRAPH}/me/accounts?` + new URLSearchParams({ fields: "id,name,access_token", limit: "100", access_token: long.access_token }));
    const pages = list.data.map((p) => ({ id: p.id, name: p.name, token: p.access_token }));
    if (!pages.length) return back({ error: "No Pages were shared. Connect again and select a Page." });
    back({ session: seal({ pages, exp: Date.now() + 55 * 24 * 3600e3 }), nonce });
  } catch (e) {
    console.error("Facebook connect:", e.message);
    back({ error: "Could not connect to Facebook. Please try again." });
  }
});

const json = express.json({ limit: "200kb" });
function session(req, res, next) {
  try { req.fb = open(req.body.session); next(); }
  catch { res.status(401).json({ error: "Please connect Facebook again." }); }
}

router.post("/api/connect/pages", json, session, (req, res) => {
  res.json({ pages: req.fb.pages.map(({ id, name }) => ({ id, name })) });
});

router.post("/api/connect/post", json, session, async (req, res) => {
  const page = req.fb.pages.find((p) => p.id === req.body.pageId);
  const message = String(req.body.message || "").trim();
  if (!page || !message) return res.status(400).json({ error: "Choose a Page and write a message." });
  try {
    const data = await graph(`${GRAPH}/${page.id}/feed`, { method: "POST", body: new URLSearchParams({ message, access_token: page.token }) });
    res.json({ id: data.id });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

module.exports = router;
