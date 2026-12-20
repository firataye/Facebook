# Facebook Multi-Page Reels Publisher — No Database

A static HTML dashboard plus a Node.js API. Select one, multiple, or all configured Facebook Pages and publish the same video to each Page. No database or permanent video storage is used.

## Architecture

- `index.html`: static frontend; host on GitHub Pages.
- `server.js`: Node.js backend; deploy to Render, Railway, Fly.io, or a VPS.
- Page tokens: private environment variable `PAGES_JSON` on the backend host.
- Video: held in server RAM and sent to Meta; no disk/database storage.

**GitHub Pages cannot run Node.js.** It hosts the HTML only. The backend must run on a Node.js host.

## 1. Meta requirements

The Page Reel API is for Facebook Pages, not personal profiles or Groups. The app/user must have the required Page access and permissions, including `pages_show_list`, `pages_read_engagement`, and `pages_manage_posts`. App Review / Live mode may be required when publishing for users outside app roles.

The API flow used is:
1. `POST /{page-id}/video_reels` with `upload_phase=start`.
2. Upload the video bytes to the exact `upload_url` returned by Meta.
3. `POST /{page-id}/video_reels` with `upload_phase=finish`, `video_id`, and `video_state=PUBLISHED`.

Meta may take additional time to process the Reel after accepting the publish request. The dashboard labels this as “Accepted by Meta,” not guaranteed visible/published.

Official reference: https://developers.facebook.com/docs/graph-api/reference/page/video_reels/

## 2. IMPORTANT: token security

Tokens were included in a message shared with this project. Treat them as compromised:
- Revoke the exposed tokens.
- Generate fresh Page Access Tokens.
- Do not paste tokens into ChatGPT, `index.html`, `.env.example`, GitHub commits, or public issues.
- Put fresh tokens only in the hosting provider's private environment-variable dashboard.
- Keep the GitHub repository private if appropriate, but private GitHub is not a substitute for secret storage.

## 3. Configure the backend

1. Push `server.js`, `package.json`, and `.gitignore` to a GitHub repository.
2. Create a Node.js Web Service from that repository at your chosen host.
3. Build command: `npm install`
4. Start command: `npm start`
5. Set Node.js version 20 or newer.
6. Add environment variables in the host dashboard:
   - `ADMIN_PASSWORD`: a unique random password, at least 24 characters.
   - `FRONTEND_ORIGIN`: exact GitHub Pages origin, e.g. `https://username.github.io`. If using a custom domain, use that exact origin instead.
   - `META_API_VERSION`: `v27.0` is the latest Graph API version listed by Meta at the time this project was prepared; check Meta's versioning page before deploying.
   - `PAGES_JSON`: JSON array with all 11 Page IDs, names, and fresh Page tokens.
   - `MAX_VIDEO_BYTES`: choose a value allowed by your hosting plan and memory.
   - Optional timeout variables shown in `.env.example`.
7. Deploy.
8. Visit `https://YOUR-BACKEND/api/health`. It should report `ok: true`, `database: false`, and `configuredPages: 11`.

### PAGES_JSON format

Add all 11 entries in the host environment variable. Do not use the old exposed tokens. Example only:

```json
[
  {"id":"1448345441700369","name":"ibsee","accessToken":"FRESH_TOKEN_1"},
  {"id":"1401930096346431","name":"ekram","accessToken":"FRESH_TOKEN_2"},
  {"id":"1538321456020177","name":"jamilaa","accessToken":"FRESH_TOKEN_3"},
  {"id":"1388796754327118","name":"lalaia","accessToken":"FRESH_TOKEN_4"},
  {"id":"1523468347511437","name":"amira","accessToken":"FRESH_TOKEN_5"},
  {"id":"1442635582268811","name":"hana","accessToken":"FRESH_TOKEN_6"},
  {"id":"1537949129391731","name":"zara saudi","accessToken":"FRESH_TOKEN_7"},
  {"id":"1420212101183549","name":"mariam","accessToken":"FRESH_TOKEN_8"},
  {"id":"1378325735374258","name":"samira","accessToken":"FRESH_TOKEN_9"},
  {"id":"1401258933081091","name":"jamila","accessToken":"FRESH_TOKEN_10"},
  {"id":"1421758671031347","name":"layila","accessToken":"FRESH_TOKEN_11"}
]
```

Keep this JSON in the hosting dashboard only. Do not commit it to GitHub.

## 4. Configure GitHub Pages frontend

1. Add `index.html` to the root of your frontend repository.
2. Enable GitHub Pages in repository Settings.
3. Open the published page.
4. Enter your backend HTTPS URL in the “Backend server URL” field.
5. Enter `ADMIN_PASSWORD` and tap “Load Pages.”
6. Select one, several, or all Pages.
7. Choose one video, enter a caption/title, and publish.

The backend CORS allowlist must exactly match the website origin, including scheme and hostname, without a path. If your frontend is `https://username.github.io/repo/`, the origin is `https://username.github.io`.

## 5. Local development

```bash
npm install
cp .env.example .env
# Edit .env with fresh tokens and a strong password.
npm start
```

Use a local static server to serve `index.html`, then enter `http://localhost:3000` only if the frontend is served from the same server; otherwise configure `FRONTEND_ORIGIN` for the local frontend origin. Do not expose this local test server publicly with real tokens.

## 6. Multi-Page publishing behavior

- The frontend sends one video and the selected Page IDs.
- The backend publishes to Pages sequentially, not in parallel, to reduce memory and outbound load.
- The same video bytes are reused from RAM for each selected Page.
- A result is shown for each Page; one Page failure does not stop the remaining Pages.
- Meta may accept the request while the video is still processing. Check the Page/Reels destination to confirm final visibility.

## 7. Hosting and limits

- This version buffers the entire video in RAM. The host must support the configured request size and enough memory.
- Start with a modest file size limit; increase only after testing the host's memory, timeout, and request-body limits.
- Some free hosting plans sleep, restart, or impose request limits. A long video upload to 11 Pages may exceed those limits.
- This implementation does not resume interrupted uploads.
- No database is used, but the host still runs the Node.js server and stores environment variables.

## 8. API endpoints

- `GET /api/health`: public health check.
- `GET /api/pages`: protected list of Page names and IDs only.
- `POST /api/reels/publish`: protected multipart upload with `pageIds`, `title`, `caption`, and `video`.

Authorization format: `Authorization: Bearer YOUR_ADMIN_PASSWORD`.

## 9. Troubleshooting

- `190`: token invalid, expired, or revoked.
- `200`: permission or Page access issue.
- `100`: invalid request parameter or upload issue.
- CORS error: `FRONTEND_ORIGIN` does not exactly match the published website origin.
- `413`: video exceeds configured upload size or host limit.
- Timeout / memory error: reduce file size, increase host resources, or use a streaming/resumable upload architecture.
- Page not listed: check Page access and the token's `pages_show_list` permission.

This project is a starter implementation. Verify your app's permissions, Page roles, API version, media eligibility, and Meta review status before production use.
