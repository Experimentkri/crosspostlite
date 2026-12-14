# CrossPost Lite

Upload **one video** → publish or schedule it to **YouTube, Facebook (Page Reel), Instagram (Reel) and TikTok** at once.

Built to be light: **one Node service, zero npm dependencies**, no build step. Runs on Render's free tier (512 MB).

> ⚠️ Honest truth first: no app can post to your accounts without each platform's permission.
> You must create your own free developer app on Google / Meta / TikTok and connect your accounts once (steps below).
> TikTok keeps direct posts **private** until it audits your app — the "Send to TikTok drafts" mode works around that.
> Meta works for **your own** Page/Instagram in development mode; posting for other people needs Meta App Review.

---

## 1. Deploy on Render (free)

1. Push this folder to a GitHub repo.
2. Render Dashboard → **New → Blueprint** → select the repo. `render.yaml` creates one **free** web service.
3. When asked, set:
   - `ADMIN_PASSWORD` — password for your app login (required, otherwise anyone with the link can use it)
   - `CRON_SECRET` — any random string (used in step 3)
   - Other keys can stay empty for now; add them later in **Environment**.
4. Deploy. Then set env `BASE_URL=https://your-app.onrender.com` (your real Render URL) and redeploy once — scheduled Instagram posts need it.
5. Open your app, log in, tick **Test mode**, publish a test job to all 4 platforms. If the queue shows `done`, scheduling works.

Local run: `ADMIN_PASSWORD=test node server.js` → http://localhost:3000 (Node 20+)

## 2. Make scheduling reliable on the free tier (important)

Render free **sleeps after 15 minutes** without traffic and **wipes local files** on sleep/restart/redeploy. So by default:

- Publish-now with an uploaded file: ✅ works
- Scheduled post hours later with an uploaded file: ❌ file + job may be wiped

Fix it free, 3 parts:

1. **Use a public video URL** for scheduled posts (direct https `.mp4` link, e.g. from Cloudinary/Supabase Storage/your own hosting). The app downloads it at publish time; Instagram/Facebook fetch it directly.
2. **Free Supabase storage for jobs/tokens:** create a free project at supabase.com → SQL Editor → run `supabase.sql` → Settings → API → copy **Project URL** and **service_role key** into Render env as `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`. Redeploy. The app banner warning disappears.
3. **Wake-up ping:** create a free job at cron-job.org (or similar) hitting
   `https://your-app.onrender.com/api/cron?key=YOUR_CRON_SECRET` every **5 minutes**.
   This wakes the service and runs any due scheduled posts. Note: a service kept awake 24/7 uses ~744 of your 750 free instance-hours/month — fine for **one** free service, not two.

## 3. Connect YouTube

1. console.cloud.google.com → new project → enable **YouTube Data API v3**.
2. OAuth consent screen: External, add yourself as a test user.
   - Note: while the consent screen is in **Testing**, refresh tokens expire after **7 days** (reconnect weekly), or publish the app / verify it for long-lived tokens.
3. Credentials → OAuth client ID → **Web application** → Authorized redirect URI:
   `https://your-app.onrender.com/auth/youtube/callback`
4. Put client id/secret in Render env: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Redeploy.
5. In the app: **Accounts → YouTube → Connect**.

## 4. Connect Facebook + Instagram (Meta)

Requirements: a **Facebook Page** (personal profiles can't auto-post) and an **Instagram Business/Creator** account **linked to that Page**.

1. developers.facebook.com → Create app → add **Facebook Login**.
2. Valid OAuth Redirect URI: `https://your-app.onrender.com/auth/meta/callback`
3. Put app id/secret in Render env: `META_APP_ID`, `META_APP_SECRET`. Redeploy.
4. In the app: **Accounts → Facebook → Connect**, approve your Page. If you have several Pages, pick the right one in Accounts.
5. Permissions used: `pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish`.
   In development mode these work for people with a role on your Meta app (you). For other users, submit for **App Review + Business Verification**.

## 5. Connect TikTok

1. developers.tiktok.com → create app → add **Content Posting API** (enable Direct Post and Upload/inbox) + Login Kit.
2. Redirect URI: `https://your-app.onrender.com/auth/tiktok/callback`
3. Privacy Policy URL: `https://your-app.onrender.com/privacy` · Terms URL: `https://your-app.onrender.com/terms` (built into the app)
4. Put client key/secret in Render env: `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`. Redeploy.
5. In the app: **Accounts → TikTok → Connect**.
6. Until TikTok **audits** your app, Direct Post only works as **private (SELF_ONLY)** and the TikTok account may need to be private while testing. Use **"Send to TikTok drafts"** mode to finish posting publicly in the TikTok app, or apply for the audit in the TikTok developer portal.

## Using it

- **Publish now:** pick a file (max `MAX_UPLOAD_MB`, default 100) *or* paste a video URL → title/caption → platforms → Publish.
- **Schedule:** same, but set date/time (your browser's timezone) and prefer a video URL + Supabase + cron ping.
- **Best video format for all 4:** MP4, H.264 + AAC, 9:16 (1080×1920), 3–90 seconds. That fits Shorts, Reels and TikTok.
- **Queue:** per-platform status, links, error messages, retry-failed and delete.
- One platform failing doesn't stop the others.

## Env vars

See `.env.example`. Never commit real secrets; set them only in Render.

## How it works (for developers)

- `server.js` — HTTP server, admin login (signed cookie), upload (streamed to disk), scheduler (20s tick + `/api/cron`), job queue.
- `lib/oauth.js` — Google / Meta / TikTok OAuth connect flows.
- `lib/publishers.js` — YouTube resumable upload; Facebook Reel 3-step `video_reels` + rupload; Instagram Reel container → poll → publish; TikTok Direct Post / inbox draft with chunked FILE_UPLOAD.
- `lib/store.js` — state in Supabase (REST, no SDK) or local JSON; account tokens encrypted AES-256-GCM with `APP_SECRET`. **If `APP_SECRET` changes, reconnect accounts.**
- `public/index.html` — whole UI, no framework.

## Limits to know

- Render free: 512 MB RAM, sleeps when idle, ~750 instance-hours/month, limited bandwidth — keep videos small.
- Publishing runs one platform at a time on purpose (light on RAM). A big video to 4 platforms takes a few minutes.
- Platform rules still apply: rate limits, video specs, and each platform's app-review/audit rules above.
