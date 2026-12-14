'use strict';
// CrossPost Lite — one light Node service, zero dependencies.
// Publish/schedule one video to YouTube, Facebook, Instagram, TikTok.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./lib/store');
const oauth = require('./lib/oauth');
const { publishJob } = require('./lib/publishers');
const { makeSession, validSession, parseCookies, sendJson, readJson, id, esc } = require('./lib/util');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const MAX_UPLOAD = (Number(process.env.MAX_UPLOAD_MB) || 100) * 1024 * 1024;
const PLATFORMS = ['youtube', 'facebook', 'instagram', 'tiktok'];
const running = new Set();

const baseUrl = req => (process.env.BASE_URL || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`).replace(/\/$/, '');
const isAuthed = req => !ADMIN_PASSWORD || validSession(parseCookies(req).session);

function accountSummary() {
  const yt = store.getAccount('youtube');
  const meta = store.getAccount('meta');
  const tt = store.getAccount('tiktok');
  const page = meta?.pages?.find(p => p.id === meta.selectedPageId) || meta?.pages?.[0];
  return {
    youtube: { configured: oauth.CONFIGURED.youtube(), connected: Boolean(yt), label: yt?.channel || '' },
    facebook: { configured: oauth.CONFIGURED.meta(), connected: Boolean(page), label: page?.name || '' },
    instagram: { configured: oauth.CONFIGURED.meta(), connected: Boolean(page?.igId), label: page?.igUsername ? '@' + page.igUsername : '' },
    tiktok: { configured: oauth.CONFIGURED.tiktok(), connected: Boolean(tt), label: tt?.displayName ? '@' + tt.displayName : '' },
    metaPages: (meta?.pages || []).map(p => ({ id: p.id, name: p.name, igUsername: p.igUsername, selected: p.id === meta.selectedPageId })),
    storage: store.useSupabase ? 'supabase' : 'local-file',
    passwordSet: Boolean(ADMIN_PASSWORD),
  };
}

async function runJob(job, req) {
  if (running.has(job.id)) return;
  running.add(job.id);
  try { await publishJob(job, req ? baseUrl(req) : (process.env.BASE_URL || '').replace(/\/$/, '')); }
  catch (e) { job.status = 'failed'; job.error = e.message; await store.save(); }
  finally { running.delete(job.id); }
}
async function runDue(req) {
  const now = Date.now();
  const due = store.getState().jobs.filter(j =>
    j.status === 'scheduled' && new Date(j.scheduleAt).getTime() <= now);
  for (const job of due) await runJob(job, req);
  return due.length;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const route = `${req.method} ${url.pathname}`;
  try {
    /* public */
    if (route === 'GET /health') return sendJson(res, 200, { ok: true });
    if (route === 'GET /' || route === 'GET /index.html') {
      const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html);
    }
    if (route === 'GET /privacy' || route === 'GET /terms') {
      const title = url.pathname === '/privacy' ? 'Privacy Policy' : 'Terms of Service';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui;max-width:700px;margin:40px auto;padding:0 20px;line-height:1.6"><h1>${title}</h1><p>CrossPost Lite is a personal tool operated by its owner to publish the owner's own videos to the owner's own YouTube, Facebook, Instagram and TikTok accounts, only when the owner asks it to.</p><p>It stores OAuth tokens (encrypted) and post titles/captions only to perform that publishing. It does not sell data, show ads, or publish anything without the owner's action. Disconnecting an account in the app deletes its stored token.</p><p>Contact the site owner for questions or data deletion.</p>`);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
      // Temporary public link so Meta can fetch a locally-uploaded video.
      const [, , token, name] = url.pathname.split('/');
      const job = store.getState().jobs.find(j => j.video?.token === token);
      if (!job) { res.writeHead(404); return res.end('not found'); }
      const file = path.join(store.DATA_DIR, 'uploads', job.video.fileId);
      if (!fs.existsSync(file)) { res.writeHead(404); return res.end('gone'); }
      res.writeHead(200, { 'Content-Type': job.video.mime || 'video/mp4', 'Content-Length': fs.statSync(file).size });
      return fs.createReadStream(file).pipe(res);
    }
    if (route === 'GET /api/cron') {
      if (process.env.CRON_SECRET && url.searchParams.get('key') !== process.env.CRON_SECRET) {
        return sendJson(res, 401, { error: 'bad cron key' });
      }
      const ran = await runDue(req);
      return sendJson(res, 200, { ok: true, ran });
    }
    if (route === 'POST /api/login') {
      const { password } = await readJson(req);
      if (ADMIN_PASSWORD && password !== ADMIN_PASSWORD) return sendJson(res, 401, { error: 'Wrong password' });
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `session=${makeSession()}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 30}; SameSite=Lax`,
      });
    }

    /* OAuth callbacks (state cookie proves we started the flow) */
    const cb = url.pathname.match(/^\/auth\/(youtube|meta|tiktok)\/callback$/);
    if (req.method === 'GET' && cb) {
      const cookies = parseCookies(req);
      if (!url.searchParams.get('code') || url.searchParams.get('state') !== cookies.oauth_state) {
        res.writeHead(302, { Location: '/?msg=' + encodeURIComponent('Connect failed: bad state or cancelled.') }); return res.end();
      }
      try {
        const msg = await oauth.handleCallback(cb[1], url.searchParams.get('code'), baseUrl(req));
        res.writeHead(302, { Location: '/?msg=' + encodeURIComponent(msg) + '#accounts' });
      } catch (e) {
        res.writeHead(302, { Location: '/?msg=' + encodeURIComponent('Connect failed: ' + e.message) + '#accounts' });
      }
      return res.end();
    }

    /* everything below needs admin login */
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'login required' });

    if (route === 'GET /api/status') return sendJson(res, 200, accountSummary());
    if (route === 'POST /api/logout') {
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'session=; HttpOnly; Path=/; Max-Age=0' });
    }

    const start = url.pathname.match(/^\/auth\/(youtube|meta|tiktok)$/);
    if (req.method === 'GET' && start) {
      if (!oauth.CONFIGURED[start[1]]()) {
        res.writeHead(302, { Location: '/?msg=' + encodeURIComponent('Add the API keys for this platform in Render env vars first. See Guide.') + '#guide' });
        return res.end();
      }
      const state = crypto.randomBytes(16).toString('base64url');
      res.writeHead(302, {
        Location: oauth.authUrl(start[1], baseUrl(req), state),
        'Set-Cookie': `oauth_state=${state}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax`,
      });
      return res.end();
    }

    if (route === 'POST /api/accounts/meta/select') {
      const { pageId } = await readJson(req);
      const meta = store.getAccount('meta');
      if (!meta?.pages?.some(p => p.id === pageId)) return sendJson(res, 400, { error: 'page not found' });
      meta.selectedPageId = pageId;
      await store.setAccount('meta', meta);
      return sendJson(res, 200, accountSummary());
    }
    const disc = url.pathname.match(/^\/api\/accounts\/(youtube|meta|tiktok)\/disconnect$/);
    if (req.method === 'POST' && disc) {
      await store.setAccount(disc[1], null);
      return sendJson(res, 200, accountSummary());
    }

    if (route === 'POST /api/upload') {
      const name = (url.searchParams.get('name') || 'video.mp4').replace(/[^\w.\- ]/g, '_');
      const mime = url.searchParams.get('type') || 'video/mp4';
      const fileId = id() + path.extname(name || '.mp4');
      const dir = path.join(store.DATA_DIR, 'uploads');
      fs.mkdirSync(dir, { recursive: true });
      const out = fs.createWriteStream(path.join(dir, fileId));
      let size = 0, tooBig = false;
      req.on('data', c => { size += c.length; if (size > MAX_UPLOAD) { tooBig = true; req.destroy(); out.destroy(); fs.rmSync(path.join(dir, fileId), { force: true }); } });
      req.pipe(out);
      out.on('finish', () => {
        if (!tooBig) sendJson(res, 200, { fileId, name, size, mime });
      });
      req.on('error', () => { if (!res.headersSent) sendJson(res, 413, { error: `Video too large (max ${MAX_UPLOAD / 1048576} MB). Use a public video URL instead.` }); });
      return;
    }

    if (route === 'GET /api/jobs') {
      return sendJson(res, 200, { jobs: [...store.getState().jobs].reverse().slice(0, 100) });
    }
    if (route === 'POST /api/jobs') {
      const body = await readJson(req);
      const platforms = (body.platforms || []).filter(p => PLATFORMS.includes(p));
      if (!platforms.length) return sendJson(res, 400, { error: 'Select at least one platform' });
      if (!body.videoUrl && !body.fileId) return sendJson(res, 400, { error: 'Add a video file or a public video URL' });
      if (body.videoUrl && !/^https:\/\//.test(body.videoUrl)) return sendJson(res, 400, { error: 'Video URL must start with https://' });
      const scheduleAt = body.scheduleAt ? new Date(body.scheduleAt) : null;
      if (scheduleAt && isNaN(scheduleAt)) return sendJson(res, 400, { error: 'Bad schedule time' });
      const job = {
        id: id(),
        title: String(body.title || '').slice(0, 200),
        caption: String(body.caption || '').slice(0, 2200),
        platforms,
        video: body.videoUrl
          ? { type: 'url', url: body.videoUrl }
          : { type: 'file', fileId: body.fileId, name: body.fileName || 'video.mp4', mime: body.fileType || 'video/mp4', token: id() },
        privacy: body.privacy === 'private' ? 'private' : 'public',
        tiktokMode: body.tiktokMode === 'draft' ? 'draft' : 'direct',
        testMode: Boolean(body.testMode),
        scheduleAt: scheduleAt ? scheduleAt.toISOString() : null,
        status: scheduleAt && scheduleAt > new Date() ? 'scheduled' : 'queued',
        results: {}, createdAt: new Date().toISOString(),
      };
      store.getState().jobs.push(job);
      await store.save();
      if (job.status === 'queued') runJob(job, req); // publish now, in background
      return sendJson(res, 201, { job });
    }
    const jobAction = url.pathname.match(/^\/api\/jobs\/([\w-]+)(\/run)?$/);
    if (jobAction && (req.method === 'DELETE' || req.method === 'POST')) {
      const jobs = store.getState().jobs;
      const job = jobs.find(j => j.id === jobAction[1]);
      if (!job) return sendJson(res, 404, { error: 'job not found' });
      if (req.method === 'DELETE') {
        store.getState().jobs = jobs.filter(j => j.id !== job.id);
        await store.save();
        return sendJson(res, 200, { ok: true });
      }
      job.status = 'queued';
      await store.save();
      runJob(job, req);
      return sendJson(res, 200, { job });
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(route, e);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
  }
});

(async () => {
  await store.load();
  server.listen(PORT, () => console.log(`CrossPost Lite on :${PORT} storage=${store.useSupabase ? 'supabase' : 'local-file'}`));
  setInterval(() => runDue(null).catch(e => console.error('scheduler', e.message)), 20000);
})();
