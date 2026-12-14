'use strict';
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { fetchJson, sleep } = require('./util');
const store = require('./store');

const GRAPH = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v25.0'}`;
const TMP = path.join(store.DATA_DIR, 'tmp');

/* ---------- video source helpers ---------- */
function publicVideoUrl(job, baseUrl) {
  if (job.video.type === 'url') return job.video.url;
  // Local upload: Meta fetches it from us (works while the service is awake).
  return `${baseUrl}/media/${job.video.token}/${encodeURIComponent(job.video.name)}`;
}
async function ensureLocalFile(job) {
  if (job.video.type === 'file') {
    const p = path.join(store.DATA_DIR, 'uploads', job.video.fileId);
    if (!fs.existsSync(p)) throw new Error('Uploaded file is gone (Render free wipes files on sleep). Use a public video URL for scheduled posts.');
    return { path: p, size: fs.statSync(p).size, mime: job.video.mime || 'video/mp4' };
  }
  fs.mkdirSync(TMP, { recursive: true });
  const p = path.join(TMP, job.id + '.mp4');
  if (!fs.existsSync(p)) {
    const res = await fetch(job.video.url);
    if (!res.ok || !res.body) throw new Error(`Could not download video URL (${res.status})`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(p));
  }
  return { path: p, size: fs.statSync(p).size, mime: 'video/mp4' };
}
const caption = job => [job.title, job.caption].filter(Boolean).join('\n\n').slice(0, 2200);

/* ---------- YouTube ---------- */
async function youtubeAccessToken(account) {
  if (account.accessToken && account.expiresAt > Date.now() + 60000) return account.accessToken;
  const { data } = await fetchJson('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: account.refreshToken, grant_type: 'refresh_token',
    }),
  });
  account.accessToken = data.access_token;
  account.expiresAt = Date.now() + data.expires_in * 1000;
  await store.setAccount('youtube', account);
  return account.accessToken;
}
async function publishYouTube(job) {
  const account = store.getAccount('youtube');
  if (!account?.refreshToken) throw new Error('YouTube not connected. Go to Accounts and connect it.');
  const token = await youtubeAccessToken(account);
  const file = await ensureLocalFile(job);
  const meta = {
    snippet: { title: (job.title || 'Untitled').slice(0, 100), description: job.caption || '', categoryId: '22' },
    status: { privacyStatus: job.privacy === 'private' ? 'private' : 'public', selfDeclaredMadeForKids: false },
  };
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      'X-Upload-Content-Length': String(file.size), 'X-Upload-Content-Type': file.mime,
    },
    body: JSON.stringify(meta),
  });
  if (!init.ok) throw new Error(`YouTube init ${init.status}: ${(await init.text()).slice(0, 400)}`);
  const session = init.headers.get('location');
  const up = await fetch(session, {
    method: 'PUT',
    headers: { 'Content-Length': String(file.size), 'Content-Type': file.mime },
    body: fs.createReadStream(file.path), duplex: 'half',
  });
  const data = await up.json().catch(() => ({}));
  if (!up.ok) throw new Error(`YouTube upload ${up.status}: ${JSON.stringify(data).slice(0, 400)}`);
  return { id: data.id, url: `https://youtu.be/${data.id}` };
}

/* ---------- Facebook Page Reel ---------- */
async function publishFacebook(job, baseUrl) {
  const account = store.getAccount('meta');
  const page = account?.pages?.find(p => p.id === account.selectedPageId) || account?.pages?.[0];
  if (!page) throw new Error('Facebook Page not connected. Go to Accounts and connect Meta.');
  const start = await fetchJson(`${GRAPH}/${page.id}/video_reels`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ upload_phase: 'start', access_token: page.accessToken }),
  });
  const videoId = start.data.video_id;
  const uploadUrl = start.data.upload_url || `https://rupload.facebook.com/video-upload/${videoId}`;
  if (job.video.type === 'url') {
    const r = await fetch(uploadUrl, { method: 'POST', headers: { Authorization: `OAuth ${page.accessToken}`, file_url: job.video.url } });
    if (!r.ok) throw new Error(`Facebook upload ${r.status}: ${(await r.text()).slice(0, 400)}`);
  } else {
    const file = await ensureLocalFile(job);
    const r = await fetch(uploadUrl, {
      method: 'POST',
      headers: { Authorization: `OAuth ${page.accessToken}`, offset: '0', file_size: String(file.size) },
      body: fs.createReadStream(file.path), duplex: 'half',
    });
    if (!r.ok) throw new Error(`Facebook upload ${r.status}: ${(await r.text()).slice(0, 400)}`);
  }
  await fetchJson(`${GRAPH}/${page.id}/video_reels`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      upload_phase: 'finish', video_id: videoId, video_state: 'PUBLISHED',
      description: caption(job), access_token: page.accessToken,
    }),
  });
  return { id: videoId, url: `https://www.facebook.com/reel/${videoId}` };
}

/* ---------- Instagram Reel ---------- */
async function publishInstagram(job, baseUrl) {
  const account = store.getAccount('meta');
  const page = account?.pages?.find(p => p.id === account.selectedPageId) || account?.pages?.[0];
  if (!page?.igId) throw new Error('No Instagram Business/Creator account linked to your Facebook Page. Link it in Meta Business settings, then reconnect.');
  const { data: container } = await fetchJson(`${GRAPH}/${page.igId}/media`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      media_type: 'REELS', video_url: publicVideoUrl(job, baseUrl),
      caption: caption(job), share_to_feed: 'true', access_token: page.accessToken,
    }),
  });
  for (let i = 0; i < 30; i++) {
    await sleep(5000);
    const { data } = await fetchJson(`${GRAPH}/${container.id}?fields=status_code&access_token=${encodeURIComponent(page.accessToken)}`);
    if (data.status_code === 'FINISHED') break;
    if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') throw new Error(`Instagram processing ${data.status_code}. Check video is MP4/MOV, 9:16, 3s-15min.`);
    if (i === 29) throw new Error('Instagram processing timed out (container kept, try again).');
  }
  const { data: published } = await fetchJson(`${GRAPH}/${page.igId}/media_publish`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ creation_id: container.id, access_token: page.accessToken }),
  });
  return { id: published.id, url: page.igUsername ? `https://www.instagram.com/${page.igUsername}/reels/` : 'https://www.instagram.com/' };
}

/* ---------- TikTok ---------- */
async function tiktokAccessToken(account) {
  if (account.accessToken && account.expiresAt > Date.now() + 60000) return account.accessToken;
  const { data } = await fetchJson('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_key: process.env.TIKTOK_CLIENT_KEY, client_secret: process.env.TIKTOK_CLIENT_SECRET,
      grant_type: 'refresh_token', refresh_token: account.refreshToken,
    }),
  });
  account.accessToken = data.access_token;
  account.refreshToken = data.refresh_token || account.refreshToken;
  account.expiresAt = Date.now() + data.expires_in * 1000;
  await store.setAccount('tiktok', account);
  return account.accessToken;
}
async function publishTikTok(job) {
  const account = store.getAccount('tiktok');
  if (!account?.refreshToken) throw new Error('TikTok not connected. Go to Accounts and connect it.');
  const token = await tiktokAccessToken(account);
  const file = await ensureLocalFile(job);
  const draft = job.tiktokMode === 'draft';
  // Direct Post: ask TikTok which privacy levels this creator may use.
  let privacy = job.privacy === 'public' ? 'PUBLIC_TO_EVERYONE' : 'SELF_ONLY';
  if (!draft) {
    const { data } = await fetchJson('https://open.tiktokapis.com/v2/post/publish/creator_info/query/', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' }, body: '{}',
    });
    const options = data.data?.privacy_level_options || [];
    if (options.length && !options.includes(privacy)) privacy = options.includes('SELF_ONLY') ? 'SELF_ONLY' : options[0];
  }
  const CHUNK = 10 * 1024 * 1024;
  const totalChunks = file.size <= CHUNK ? 1 : Math.ceil(file.size / CHUNK);
  const chunkSize = totalChunks === 1 ? file.size : CHUNK;
  const initBody = draft
    ? { source_info: { source: 'FILE_UPLOAD', video_size: file.size, chunk_size: chunkSize, total_chunk_count: totalChunks } }
    : {
        post_info: {
          title: caption(job).slice(0, 2200), privacy_level: privacy,
          disable_duet: false, disable_comment: false, disable_stitch: false,
        },
        source_info: { source: 'FILE_UPLOAD', video_size: file.size, chunk_size: chunkSize, total_chunk_count: totalChunks },
      };
  const endpoint = draft
    ? 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/'
    : 'https://open.tiktokapis.com/v2/post/publish/video/init/';
  const { data: init } = await fetchJson(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(initBody),
  });
  if (init.error?.code && init.error.code !== 'ok') throw new Error(`TikTok init: ${init.error.code} ${init.error.message || ''}`);
  const uploadUrl = init.data.upload_url;
  const fd = fs.openSync(file.path, 'r');
  try {
    for (let i = 0; i < totalChunks; i++) {
      const start = i * chunkSize;
      const end = i === totalChunks - 1 ? file.size - 1 : start + chunkSize - 1;
      const len = end - start + 1;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      const r = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(len), 'Content-Range': `bytes ${start}-${end}/${file.size}` },
        body: buf,
      });
      if (!r.ok && r.status !== 201 && r.status !== 206) throw new Error(`TikTok chunk ${i + 1} failed ${r.status}: ${(await r.text()).slice(0, 300)}`);
    }
  } finally { fs.closeSync(fd); }
  return {
    id: init.data.publish_id,
    url: 'https://www.tiktok.com/',
    note: draft ? 'Sent to TikTok inbox drafts — finish posting in the TikTok app.'
      : privacy === 'SELF_ONLY' ? 'Posted as private (SELF_ONLY). Public posting needs TikTok audit approval.' : 'Posted public.',
  };
}

const PUBLISHERS = {
  youtube: publishYouTube,
  facebook: publishFacebook,
  instagram: publishInstagram,
  tiktok: publishTikTok,
};

async function publishJob(job, baseUrl) {
  job.status = 'publishing';
  job.results = job.results || {};
  await store.save();
  for (const platform of job.platforms) {
    if (job.results[platform]?.status === 'done') continue;
    try {
      const result = job.testMode
        ? { id: 'test-' + platform, url: '#', note: 'Test mode — nothing was really published.' }
        : await PUBLISHERS[platform](job, baseUrl);
      job.results[platform] = { status: 'done', ...result, at: new Date().toISOString() };
    } catch (e) {
      job.results[platform] = { status: 'failed', error: e.message, at: new Date().toISOString() };
    }
    await store.save();
  }
  const vals = job.platforms.map(p => job.results[p]?.status);
  job.status = vals.every(s => s === 'done') ? 'done' : vals.some(s => s === 'done') ? 'partial' : 'failed';
  job.finishedAt = new Date().toISOString();
  await store.save();
  return job;
}

module.exports = { publishJob };
