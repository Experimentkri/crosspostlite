'use strict';
const { fetchJson } = require('./util');
const store = require('./store');

const GRAPH = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v25.0'}`;

const CONFIGURED = {
  youtube: () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
  meta: () => Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET),
  tiktok: () => Boolean(process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET),
};

function authUrl(platform, baseUrl, state) {
  if (platform === 'youtube') {
    const q = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: `${baseUrl}/auth/youtube/callback`,
      response_type: 'code', access_type: 'offline', prompt: 'consent', state,
      scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
  }
  if (platform === 'meta') {
    const q = new URLSearchParams({
      client_id: process.env.META_APP_ID,
      redirect_uri: `${baseUrl}/auth/meta/callback`,
      response_type: 'code', state,
      scope: 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish',
    });
    return `https://www.facebook.com/${process.env.META_GRAPH_VERSION || 'v25.0'}/dialog/oauth?${q}`;
  }
  if (platform === 'tiktok') {
    const q = new URLSearchParams({
      client_key: process.env.TIKTOK_CLIENT_KEY,
      redirect_uri: `${baseUrl}/auth/tiktok/callback`,
      response_type: 'code', state,
      scope: 'user.info.basic,video.publish,video.upload',
    });
    return `https://www.tiktok.com/v2/auth/authorize/?${q}`;
  }
  throw new Error('Unknown platform');
}

async function handleCallback(platform, code, baseUrl) {
  if (platform === 'youtube') {
    const { data } = await fetchJson('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${baseUrl}/auth/youtube/callback`, grant_type: 'authorization_code',
      }),
    });
    if (!data.refresh_token) throw new Error('Google did not return a refresh token. Remove app access in your Google account, then reconnect.');
    let channel = '';
    try {
      const { data: ch } = await fetchJson('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { Authorization: `Bearer ${data.access_token}` },
      });
      channel = ch.items?.[0]?.snippet?.title || '';
    } catch { /* name is optional */ }
    await store.setAccount('youtube', {
      refreshToken: data.refresh_token, accessToken: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000, channel,
    });
    return `YouTube connected${channel ? ': ' + channel : ''}`;
  }

  if (platform === 'meta') {
    const short = await fetchJson(`${GRAPH}/oauth/access_token?` + new URLSearchParams({
      client_id: process.env.META_APP_ID, client_secret: process.env.META_APP_SECRET,
      redirect_uri: `${baseUrl}/auth/meta/callback`, code,
    }));
    const long = await fetchJson(`${GRAPH}/oauth/access_token?` + new URLSearchParams({
      grant_type: 'fb_exchange_token', client_id: process.env.META_APP_ID,
      client_secret: process.env.META_APP_SECRET, fb_exchange_token: short.data.access_token,
    }));
    const { data: pagesData } = await fetchJson(
      `${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=50&access_token=${encodeURIComponent(long.data.access_token)}`);
    const pages = (pagesData.data || []).map(p => ({
      id: p.id, name: p.name, accessToken: p.access_token,
      igId: p.instagram_business_account?.id || null,
      igUsername: p.instagram_business_account?.username || null,
    }));
    if (!pages.length) throw new Error('No Facebook Page found. You need a Facebook Page (personal profiles cannot auto-post).');
    const preferred = pages.find(p => p.igId) || pages[0];
    await store.setAccount('meta', { pages, selectedPageId: preferred.id });
    return `Meta connected: ${preferred.name}${preferred.igUsername ? ' + Instagram @' + preferred.igUsername : ' (no Instagram linked to this Page)'}`;
  }

  if (platform === 'tiktok') {
    const { data } = await fetchJson('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_key: process.env.TIKTOK_CLIENT_KEY, client_secret: process.env.TIKTOK_CLIENT_SECRET,
        code, grant_type: 'authorization_code', redirect_uri: `${baseUrl}/auth/tiktok/callback`,
      }),
    });
    if (!data.access_token) throw new Error('TikTok token exchange failed: ' + JSON.stringify(data).slice(0, 300));
    let displayName = '';
    try {
      const { data: user } = await fetchJson('https://open.tiktokapis.com/v2/user/info/?fields=display_name,username', {
        headers: { Authorization: `Bearer ${data.access_token}` },
      });
      displayName = user.data?.user?.username || user.data?.user?.display_name || '';
    } catch { /* optional */ }
    await store.setAccount('tiktok', {
      accessToken: data.access_token, refreshToken: data.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000, openId: data.open_id, displayName,
    });
    return `TikTok connected${displayName ? ': @' + displayName : ''}`;
  }
  throw new Error('Unknown platform');
}

module.exports = { CONFIGURED, authUrl, handleCallback };
