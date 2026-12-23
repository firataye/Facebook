import express from "express";
import multer from "multer";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";

dotenv.config();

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
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error("PAGES_JSON must be a non-empty JSON array.");
  }

  const ids = new Set();
  for (const [index, page] of pages.entries()) {
    if (!page?.id || !page?.name || !page?.accessToken) {
      throw new Error(`Page entry ${index + 1} must contain id, name, and accessToken.`);
    }
    if (ids.has(String(page.id))) {
      throw new Error(`Duplicate Page ID: ${page.id}`);
    }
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

const maxBytes = Number(process.env.MAX_VIDEO_BYTES || 200 * 1024 * 1024);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxBytes, files: 1, fields: 10 },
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
  limits: { fileSize: maxPhotoBytes, files: 1, fields: 10 },
  fileFilter(req, file, callback) {
    const allowedMime = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
    const allowedExt = /\.(jpe?g|png|webp)$/i.test(file.originalname || "");
    if (!allowedMime.has(file.mimetype) && !allowedExt) {
      return callback(new Error("Please upload a JPG, PNG, or WebP photo."));
    }
    callback(null, true);
  }
});

function requireAdmin(req, res, next) {
  const auth = req.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || token !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Unauthorized. Check your publishing password." });
  }
  next();
}

function getConfiguredPage(id) {
  return pages.find((page) => String(page.id) === String(id));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

// Posts a first comment to the published Reel or Photo with short retries.
async function postCommentToObject({ page, objectId, comment, initialDelays = [5000, 10000, 15000] }) {
  let lastError = null;

  for (const delay of initialDelays) {
    await sleep(delay);
    try {
      const commentUrl = new URL(`https://graph.facebook.com/${API_VERSION}/${objectId}/comments`);
      commentUrl.searchParams.set("access_token", page.accessToken);
      commentUrl.searchParams.set("message", comment);

      const data = await metaPost(commentUrl);
      return {
        commentStatus: "posted",
        commentId: data?.id ? String(data.id) : undefined
      };
    } catch (error) {
      lastError = error;
      console.warn(`Comment attempt failed for Page ${page.id} object ${objectId}:`, error.meta || error.message);
    }
  }

  return {
    commentStatus: "failed",
    commentError: lastError?.meta?.error?.error_user_msg || lastError?.message || "Could not post comment."
  };
}

async function publishReelToPage({ page, videoBuffer, fileSize, caption, title, comment }) {
  // Phase 1: ask Meta to create an upload session.
  const startUrl = new URL(`https://graph.facebook.com/${API_VERSION}/${page.id}/video_reels`);
  startUrl.searchParams.set("upload_phase", "start");
  startUrl.searchParams.set("access_token", page.accessToken);

  const started = await metaPost(startUrl);
  if (!started.video_id || !started.upload_url) {
    throw new Error("Meta did not return both video_id and upload_url.");
  }

  // Phase 2: upload the actual bytes to the exact upload_url returned by Meta.
  const uploadResponse = await fetch(started.upload_url, {
    method: "POST",
    headers: {
      Authorization: `OAuth ${page.accessToken}`,
      offset: "0",
      file_size: String(fileSize),
      "Content-Type": "application/octet-stream"
    },
    body: videoBuffer,
    signal: AbortSignal.timeout(Number(process.env.META_UPLOAD_TIMEOUT_MS || 15 * 60 * 1000))
  });
  const uploaded = await readMetaResponse(uploadResponse);
  if (uploaded.success === false) {
    throw new Error("Meta did not confirm the video upload.");
  }

  // Phase 3: finish and request publication.
  const finishUrl = new URL(`https://graph.facebook.com/${API_VERSION}/${page.id}/video_reels`);
  finishUrl.searchParams.set("video_id", String(started.video_id));
  finishUrl.searchParams.set("upload_phase", "finish");
  finishUrl.searchParams.set("video_state", "PUBLISHED");
  finishUrl.searchParams.set("access_token", page.accessToken);
  if (caption) finishUrl.searchParams.set("description", caption);
  if (title) finishUrl.searchParams.set("title", title);

  const finished = await metaPost(finishUrl);
  const videoId = String(started.video_id);

  // Phase 4 (optional): post first comment on the newly published Reel.
  let commentResult = { commentStatus: "skipped" };
  if (comment) {
    commentResult = await postCommentToObject({ page, objectId: videoId, comment });
  }

  return {
    pageId: String(page.id),
    pageName: page.name,
    videoId,
    accepted: finished.success !== false,
    metaResponse: finished,
    ...commentResult
  };
}

async function publishPhotoToPage({ page, photoBuffer, mimeType, fileName, caption, title, comment }) {
  const photoUrl = `https://graph.facebook.com/${API_VERSION}/${page.id}/photos`;
  const form = new FormData();
  form.append("access_token", page.accessToken);
  form.append("published", "true");

  const fullCaption = [title, caption].filter(Boolean).join("\n\n").trim();
  if (fullCaption) form.append("caption", fullCaption);

  const blob = new Blob([photoBuffer], { type: mimeType || "image/jpeg" });
  form.append("source", blob, fileName || "photo.jpg");

  const published = await metaPost(photoUrl, { body: form });
  const photoId = published?.id ? String(published.id) : undefined;
  const postId = published?.post_id ? String(published.post_id) : undefined;
  const targetObjectId = postId || photoId;

  let commentResult = { commentStatus: "skipped" };
  if (comment && targetObjectId) {
    commentResult = await postCommentToObject({
      page,
      objectId: targetObjectId,
      comment,
      initialDelays: [2000, 5000]
    });
  }

  return {
    pageId: String(page.id),
    pageName: page.name,
    photoId,
    postId,
    accepted: Boolean(photoId || postId),
    metaResponse: published,
    ...commentResult
  };
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "Facebook Multi-Page Reels & Photo Publisher",
    health: "/api/health"
  });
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

app.get("/api/pages", requireAdmin, (req, res) => {
  res.json({ pages: pages.map(({ id, name }) => ({ id: String(id), name })) });
});

app.post("/api/reels/publish", requireAdmin, upload.single("video"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Select a video file first." });

  let selectedIds;
  try {
    selectedIds = JSON.parse(req.body.pageIds || "[]");
  } catch {
    return res.status(400).json({ error: "pageIds must be a JSON array." });
  }
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) {
    return res.status(400).json({ error: "Select at least one Facebook Page." });
  }
  if (selectedIds.length > pages.length) {
    return res.status(400).json({ error: "Too many Page IDs were submitted." });
  }

  const uniqueIds = [...new Set(selectedIds.map(String))];
  const selectedPages = uniqueIds.map(getConfiguredPage);
  if (selectedPages.some((page) => !page)) {
    return res.status(400).json({ error: "One or more selected Pages are not configured on the server." });
  }

  const caption = String(req.body.caption || "").trim().slice(0, 2200);
  const title = String(req.body.title || "").trim().slice(0, 255);
  const comment = String(req.body.comment || "").trim().slice(0, 2200);
  const results = [];

  for (const page of selectedPages) {
    try {
      const result = await publishReelToPage({
        page,
        videoBuffer: req.file.buffer,
        fileSize: req.file.size,
        caption,
        title,
        comment
      });
      results.push({ ...result, status: "accepted" });
    } catch (error) {
      console.error(`Reel publish failed for Page ${page.id}:`, error.meta || error.message);
      results.push({
        pageId: String(page.id),
        pageName: page.name,
        status: "failed",
        error: error.message || "Publishing failed.",
        metaError: error.meta?.error?.error_user_msg || undefined
      });
    }
  }

  const succeeded = results.filter((item) => item.status === "accepted").length;
  res.json({
    ok: succeeded > 0,
    message: `${succeeded} of ${results.length} Page(s) accepted the Reel publishing request.`,
    note: "Accepted means Meta accepted the publish request; video processing and visibility can take additional time.",
    results
  });
});

app.post("/api/photos/publish", requireAdmin, uploadPhoto.single("photo"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Select a photo file first." });

  let selectedIds;
  try {
    selectedIds = JSON.parse(req.body.pageIds || "[]");
  } catch {
    return res.status(400).json({ error: "pageIds must be a JSON array." });
  }
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) {
    return res.status(400).json({ error: "Select at least one Facebook Page." });
  }
  if (selectedIds.length > pages.length) {
    return res.status(400).json({ error: "Too many Page IDs were submitted." });
  }

  const uniqueIds = [...new Set(selectedIds.map(String))];
  const selectedPages = uniqueIds.map(getConfiguredPage);
  if (selectedPages.some((page) => !page)) {
    return res.status(400).json({ error: "One or more selected Pages are not configured on the server." });
  }

  const caption = String(req.body.caption || "").trim().slice(0, 2200);
  const title = String(req.body.title || "").trim().slice(0, 255);
  const comment = String(req.body.comment || "").trim().slice(0, 2200);
  const results = [];

  for (const page of selectedPages) {
    try {
      const result = await publishPhotoToPage({
        page,
        photoBuffer: req.file.buffer,
        mimeType: req.file.mimetype,
        fileName: req.file.originalname,
        caption,
        title,
        comment
      });
      results.push({ ...result, status: "accepted" });
    } catch (error) {
      console.error(`Photo publish failed for Page ${page.id}:`, error.meta || error.message);
      results.push({
        pageId: String(page.id),
        pageName: page.name,
        status: "failed",
        error: error.message || "Publishing failed.",
        metaError: error.meta?.error?.error_user_msg || undefined
      });
    }
  }

  const succeeded = results.filter((item) => item.status === "accepted").length;
  res.json({
    ok: succeeded > 0,
    message: `${succeeded} of ${results.length} Page(s) accepted the photo publishing request.`,
    results
  });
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
