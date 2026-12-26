import "dotenv/config";
import express from "express";
import multer from "multer";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import connectRouter, { readSession } from "./fb-connect.js";

const app = express();
const PORT = Number(process.env.PORT || 3000);
const API_VERSION = process.env.META_API_VERSION || "v27.0";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ALLOWED_ORIGINS = (process.env.FRONTEND_ORIGIN || "")
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean);

if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 24) {
  console.error("Set ADMIN_PASSWORD to a random secret of at least 24 characters.");
  process.exit(1);
}

function parsePages() {
  let pages;
  try {
    pages = JSON.parse(process.env.PAGES_JSON || "[]");
  } catch {
    throw new Error("PAGES_JSON is not valid JSON.");
  }
  if (!Array.isArray(pages)) throw new Error("PAGES_JSON must be a JSON array.");

  const ids = new Set();
  for (const [index, page] of pages.entries()) {
    if (!page?.id || !page?.name || !page?.accessToken) {
      throw new Error(`Page entry ${index + 1} must contain id, name, and accessToken.`);
    }
    if (ids.has(String(page.id))) throw new Error(`Duplicate Page ID: ${page.id}`);
    ids.add(String(page.id));
  }
  return pages;
}

let pages;
try {
  pages = parsePages();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: false
}));

app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/+$/, "");
    if (ALLOWED_ORIGINS.length === 0) return callback(null, true);
    if (ALLOWED_ORIGINS.includes("*") || ALLOWED_ORIGINS.includes(normalized)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

app.use(connectRouter);

const maxBytes = Number(process.env.MAX_VIDEO_BYTES || 200 * 1024 * 1024);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxBytes, files: 1, fields: 20 },
  fileFilter(req, file, callback) {
    const allowedMime = new Set(["video/mp4", "video/quicktime", "video/x-m4v", "video/webm"]);
    const allowedExt = /\.(mp4|mov|m4v|webm)$/i.test(file.originalname || "");
    if (!allowedMime.has(file.mimetype) && !allowedExt) {
      return callback(new Error("Please upload an MP4, MOV, M4V, or WebM video."));
    }
    callback(null, true);
  }
});

const maxPhotoBytes = Number(process.env.MAX_PHOTO_BYTES || 20 * 1024 * 1024);
const uploadPhoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxPhotoBytes, files: 1, fields: 20 },
  fileFilter(req, file, callback) {
    const allowedMime = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
    const allowedExt = /\.(jpe?g|png|webp)$/i.test(file.originalname || "");
    if (!allowedMime.has(file.mimetype) && !allowedExt) {
      return callback(new Error("Please upload a JPG, PNG, or WebP photo."));
    }
    callback(null, true);
  }
});

function requireUser(req, res, next) {
  const auth = req.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (token && token === ADMIN_PASSWORD) {
    req.pages = pages;
    return next();
  }
  try {
    req.pages = readSession(token);
    next();
  } catch {
    res.status(401).json({ error: "Unauthorized. Connect Facebook again or check your password." });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeCommentCount(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(parsed, 10000);
}

function parseCommentConfig(body) {
  const fallbackComment = String(body.comment || "").trim().slice(0, 2200);
  const fallbackCount = normalizeCommentCount(body.commentCount);

  if (!body.commentConfig) {
    return {
      mode: "self",
      commenters: [],
      defaultComment: fallbackComment,
      commentCount: fallbackCount,
      commentsByPageId: {}
    };
  }

  let parsed = {};
  try {
    parsed = typeof body.commentConfig === "string"
      ? JSON.parse(body.commentConfig)
      : body.commentConfig;
  } catch {
    parsed = {};
  }

  const mode = ["self", "other", "self_and_other"].includes(parsed.mode)
    ? parsed.mode
    : "self";
  const commenters = Array.isArray(parsed.commenters)
    ? [...new Set(parsed.commenters.map(String))]
    : [];
  const defaultComment = String(parsed.defaultComment ?? fallbackComment).trim().slice(0, 2200);
  const commentCount = normalizeCommentCount(parsed.commentCount ?? fallbackCount);
  const rawMap = parsed.commentsByPageId && typeof parsed.commentsByPageId === "object"
    ? parsed.commentsByPageId
    : {};

  const commentsByPageId = {};
  for (const [key, val] of Object.entries(rawMap)) {
    const text = String(val || "").trim().slice(0, 2200);
    if (text) commentsByPageId[String(key)] = text;
  }

  return { mode, commenters, defaultComment, commentCount, commentsByPageId };
}

function resolveCommenters({ page, availablePages, commentConfig }) {
  const byId = new Map(availablePages.map((p) => [String(p.id), p]));
  const targets = [];

  const addTarget = (targetPage, role, mapKey) => {
    if (!targetPage) return;
    const message = (
      commentConfig.commentsByPageId[mapKey] ||
      commentConfig.commentsByPageId[String(targetPage.id)] ||
      commentConfig.defaultComment ||
      ""
    ).trim();
    if (!message) return;
    targets.push({
      page: targetPage,
      role,
      message,
      repeat: commentConfig.commentCount
    });
  };

  if (commentConfig.mode === "self" || commentConfig.mode === "self_and_other") {
    addTarget(page, "self", "__self__");
  }

  if (commentConfig.mode === "other" || commentConfig.mode === "self_and_other") {
    for (const commenterId of commentConfig.commenters) {
      const commenterPage = byId.get(String(commenterId));
      if (!commenterPage) continue;
      if (commentConfig.mode === "self_and_other" && String(commenterPage.id) === String(page.id)) {
        continue;
      }
      addTarget(commenterPage, "other", String(commenterPage.id));
    }
  }

  return targets;
}

async function readMetaResponse(response) {
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; }
  catch { data = { raw: text.slice(0, 1000) }; }

  if (!response.ok || data?.error) {
    const error = new Error(data?.error?.message || `Meta returned HTTP ${response.status}.`);
    error.meta = data;
    error.status = response.status;
    throw error;
  }
  return data;
}

async function metaPost(url, options = {}) {
  const response = await fetch(url, {
    method: "POST",
    ...options,
    signal: AbortSignal.timeout(Number(process.env.META_REQUEST_TIMEOUT_MS || 15 * 60 * 1000))
  });
  return readMetaResponse(response);
}

// Posts one comment using the selected commenter Page's access token.
async function postComment({ page, objectId, comment, initialDelays = [5000, 10000, 15000] }) {
  let lastError = null;

  for (const delay of initialDelays) {
    await sleep(delay);
    try {
      const commentUrl = new URL(`https://graph.facebook.com/${API_VERSION}/${objectId}/comments`);
      commentUrl.searchParams.set("access_token", page.accessToken);
      commentUrl.searchParams.set("message", comment);
      const data = await metaPost(commentUrl);
      return { ok: true, commentId: data?.id ? String(data.id) : undefined };
    } catch (error) {
      lastError = error;
      console.warn(`Comment attempt failed by Page ${page.id} on object ${objectId}:`, error.meta || error.message);
    }
  }

  return {
    ok: false,
    error: lastError?.meta?.error?.error_user_msg || lastError?.message || "Could not post comment."
  };
}

// Runs all configured commenters (self, other Pages, or both) with per-commenter repetition.
async function runCommentTargets({ objectId, targets, initialDelays = [5000, 10000, 15000] }) {
  if (!targets.length) {
    return { commentStatus: "skipped", commentsPosted: 0, commentCount: 0, commentResults: [] };
  }

  const gapMs = Number(process.env.COMMENT_REPEAT_DELAY_MS || 1500);
  const commentResults = [];
  let totalRequested = 0;
  let totalPosted = 0;
  let lastCommentId;
  let lastError;

  for (const target of targets) {
    const repeat = normalizeCommentCount(target.repeat);
    totalRequested += repeat;
    let postedForTarget = 0;
    let targetLastId;
    let targetLastError;

    for (let i = 0; i < repeat; i++) {
      const delays = i === 0 && totalPosted === 0 ? initialDelays : [gapMs];
      const res = await postComment({
        page: target.page,
        objectId,
        comment: target.message,
        initialDelays: delays
      });
      if (res.ok) {
        postedForTarget++;
        totalPosted++;
        if (res.commentId) {
          targetLastId = res.commentId;
          lastCommentId = res.commentId;
        }
      } else {
        targetLastError = res.error;
        lastError = res.error;
        break;
      }
    }

    commentResults.push({
      commenterId: String(target.page.id),
      commenterName: target.page.name,
      role: target.role,
      requested: repeat,
      posted: postedForTarget,
      status: postedForTarget === repeat ? "posted" : (postedForTarget > 0 ? "partial" : "failed"),
      ...(targetLastId ? { commentId: targetLastId } : {}),
      ...(targetLastError ? { error: targetLastError } : {})
    });
  }

  let commentStatus = "failed";
  if (totalPosted === totalRequested && totalRequested > 0) commentStatus = "posted";
  else if (totalPosted > 0) commentStatus = "partial";

  return {
    commentStatus,
    commentCount: totalRequested,
    commentsPosted: totalPosted,
    ...(lastCommentId ? { commentId: lastCommentId } : {}),
    ...(lastError && totalPosted < totalRequested ? { commentError: lastError } : {}),
    commentResults
  };
}

async function publishReelToPage({ page, availablePages, file, caption, title, commentConfig }) {
  const startUrl = new URL(`https://graph.facebook.com/${API_VERSION}/${page.id}/video_reels`);
  startUrl.searchParams.set("upload_phase", "start");
  startUrl.searchParams.set("access_token", page.accessToken);

  const started = await metaPost(startUrl);
  if (!started.video_id || !started.upload_url) {
    throw new Error("Meta did not return both video_id and upload_url.");
  }

  const uploadResponse = await fetch(started.upload_url, {
    method: "POST",
    headers: {
      Authorization: `OAuth ${page.accessToken}`,
      offset: "0",
      file_size: String(file.size),
      "Content-Type": "application/octet-stream"
    },
    body: file.buffer,
    signal: AbortSignal.timeout(Number(process.env.META_UPLOAD_TIMEOUT_MS || 15 * 60 * 1000))
  });
  const uploaded = await readMetaResponse(uploadResponse);
  if (uploaded.success === false) throw new Error("Meta did not confirm the video upload.");

  const finishUrl = new URL(`https://graph.facebook.com/${API_VERSION}/${page.id}/video_reels`);
  finishUrl.searchParams.set("video_id", String(started.video_id));
  finishUrl.searchParams.set("upload_phase", "finish");
  finishUrl.searchParams.set("video_state", "PUBLISHED");
  finishUrl.searchParams.set("access_token", page.accessToken);
  if (caption) finishUrl.searchParams.set("description", caption);
  if (title) finishUrl.searchParams.set("title", title);

  const finished = await metaPost(finishUrl);
  const videoId = String(started.video_id);

  const targets = resolveCommenters({ page, availablePages, commentConfig });
  const commentResult = await runCommentTargets({ objectId: videoId, targets });

  return { videoId, accepted: finished.success !== false, metaResponse: finished, ...commentResult };
}

async function publishPhotoToPage({ page, availablePages, file, caption, title, commentConfig }) {
  const form = new FormData();
  form.append("access_token", page.accessToken);
  form.append("published", "true");

  const fullCaption = [title, caption].filter(Boolean).join("\n\n").trim();
  if (fullCaption) form.append("caption", fullCaption);
  form.append("source", new Blob([file.buffer], { type: file.mimetype || "image/jpeg" }), file.originalname || "photo.jpg");

  const published = await metaPost(`https://graph.facebook.com/${API_VERSION}/${page.id}/photos`, { body: form });
  const photoId = published?.id ? String(published.id) : undefined;
  const postId = published?.post_id ? String(published.post_id) : undefined;

  const targets = resolveCommenters({ page, availablePages, commentConfig });
  const objectId = postId || photoId;
  const commentResult = objectId
    ? await runCommentTargets({ objectId, targets, initialDelays: [2000, 5000] })
    : { commentStatus: "skipped", commentsPosted: 0, commentCount: 0, commentResults: [] };

  return { photoId, postId, accepted: Boolean(photoId || postId), metaResponse: published, ...commentResult };
}

function publishRoute(kind, publish) {
  return async (req, res) => {
    if (!req.file) return res.status(400).json({ error: `Select a ${kind} file first.` });

    let selectedIds;
    try {
      selectedIds = JSON.parse(req.body.pageIds || "[]");
    } catch {
      return res.status(400).json({ error: "pageIds must be a JSON array." });
    }
    if (!Array.isArray(selectedIds) || selectedIds.length === 0) {
      return res.status(400).json({ error: "Select at least one Facebook Page." });
    }

    const selected = [...new Set(selectedIds.map(String))]
      .map((id) => req.pages.find((p) => String(p.id) === id));
    if (selected.some((page) => !page)) {
      return res.status(400).json({ error: "One or more selected Pages are not available to you." });
    }

    const caption = String(req.body.caption || "").trim().slice(0, 2200);
    const title = String(req.body.title || "").trim().slice(0, 255);
    const commentConfig = parseCommentConfig(req.body);
    const results = [];

    for (const page of selected) {
      const who = { pageId: String(page.id), pageName: page.name };
      try {
        const result = await publish({
          page,
          availablePages: req.pages,
          file: req.file,
          caption,
          title,
          commentConfig
        });
        results.push({ ...who, ...result, status: "accepted" });
      } catch (error) {
        console.error(`${kind} publish failed for Page ${page.id}:`, error.meta || error.message);
        results.push({
          ...who,
          status: "failed",
          error: error.message || "Publishing failed.",
          metaError: error.meta?.error?.error_user_msg || undefined
        });
      }
    }

    const succeeded = results.filter((item) => item.status === "accepted").length;
    res.json({
      ok: succeeded > 0,
      message: `${succeeded} of ${results.length} Page(s) accepted the ${kind} publishing request.`,
      note: "Processing and visibility can take additional time.",
      results
    });
  };
}

app.get("/", (req, res) => {
  res.json({ ok: true, service: "Facebook Multi-Page Reels & Photo Publisher", health: "/api/health" });
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "Facebook Multi-Page Reels & Photo Publisher",
    database: false,
    configuredPages: pages.length,
    apiVersion: API_VERSION,
    commentsSupported: true,
    photosSupported: true
  });
});

app.get("/api/pages", requireUser, (req, res) => {
  res.json({ pages: req.pages.map(({ id, name }) => ({ id: String(id), name })) });
});

app.post("/api/reels/publish", requireUser, upload.single("video"), publishRoute("video", publishReelToPage));
app.post("/api/photos/publish", requireUser, uploadPhoto.single("photo"), publishRoute("photo", publishPhotoToPage));

app.post("/api/text/publish", requireUser, express.json(), async (req, res) => {
  const page = req.pages.find((p) => String(p.id) === String(req.body.pageId));
  const message = String(req.body.message || "").trim();
  if (!page || !message) return res.status(400).json({ error: "Choose a Page and write a message." });
  try {
    const data = await metaPost(`https://graph.facebook.com/${API_VERSION}/${page.id}/feed`, {
      body: new URLSearchParams({ message, access_token: page.accessToken })
    });
    res.json({ ok: true, results: [{ pageName: page.name, status: "accepted", postId: data.id }] });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: "File exceeds the configured size limit." });
  }
  if (error) return res.status(400).json({ error: error.message || "Request failed." });
  next();
});

app.listen(PORT, () => {
  console.log(`Multi-Page Reels & Photo API listening on port ${PORT}; configured Pages: ${pages.length}`);
});
