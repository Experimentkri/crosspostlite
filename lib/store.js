'use strict';
const fs = require('fs');
const path = require('path');
const { encrypt, decrypt } = require('./util');

// Storage modes:
// 1) Supabase (recommended on Render free): set SUPABASE_URL + SUPABASE_SERVICE_KEY.
//    Jobs/tokens survive Render spin-down. Run supabase.sql once.
// 2) Local JSON file (default): fine locally / publish-now, but Render free wipes
//    the filesystem on spin-down, restart and redeploy.
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const useSupabase = Boolean(SUPABASE_URL && SUPABASE_KEY);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'state.json');

let state = { accounts: {}, jobs: [] };
let saveChain = Promise.resolve();

async function load() {
  if (useSupabase) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/app_state?id=eq.1&select=data`, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    });
    if (!res.ok) throw new Error(`Supabase load failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const rows = await res.json();
    if (rows[0]?.data) state = { accounts: {}, jobs: [], ...rows[0].data };
  } else {
    try { state = { accounts: {}, jobs: [], ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch { /* fresh */ }
  }
  return state;
}

function save() {
  const snapshot = JSON.stringify(state);
  saveChain = saveChain.then(async () => {
    if (useSupabase) {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/app_state`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates',
        },
        body: JSON.stringify({ id: 1, data: JSON.parse(snapshot), updated_at: new Date().toISOString() }),
      });
      if (!res.ok) console.error('Supabase save failed', res.status, (await res.text()).slice(0, 300));
    } else {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE, snapshot);
    }
  }).catch(e => console.error('save error', e.message));
  return saveChain;
}

const getState = () => state;
const getAccount = platform => decrypt(state.accounts[platform]);
function setAccount(platform, obj) {
  if (obj) state.accounts[platform] = encrypt(obj); else delete state.accounts[platform];
  return save();
}

module.exports = { load, save, getState, getAccount, setAccount, useSupabase, DATA_DIR };
