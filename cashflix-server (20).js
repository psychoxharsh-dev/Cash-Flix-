const express = require('express');
const util = require('util');
const r2 = n => Math.round((Number(n) || 0) * 100 + (n < 0 ? -1e-9 : 1e-9)) / 100; // paise tak sahi (3.50 + 3.50 = 7.00)
const fmtAmt = n => { n = r2(n); return Number.isInteger(n) ? String(n) : n.toFixed(2); };
// ---- live log buffer (admin panel me dikhta hai, secrets chhupa ke) ----
const LOGBUF = []; let logSeq = 0;
function redactLog(s) {
  s = String(s);
  [process.env.BOT_TOKEN, process.env.ADMIN_BOT_TOKEN, process.env.SUPABASE_KEY, process.env.POSTBACK_TOKEN, process.env.GATEWAY_CLIENT_SECRET, process.env.TURNSTILE_SECRET].forEach(v => { if (v && String(v).length >= 6) s = s.split(String(v)).join('***'); });
  return s.replace(/bot\d{5,}:[A-Za-z0-9_-]{20,}/g, 'bot***').replace(/(token\W{1,4})[^\s'",}]{3,}/gi, '$1***').replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]{10,}/g, '***');
}
['log', 'info', 'warn', 'error'].forEach(lvl => {
  const orig = console[lvl].bind(console);
  console[lvl] = (...a) => {
    try {
      const msg = a.map(x => typeof x === 'string' ? x : (x instanceof Error ? (x.stack || x.message) : util.inspect(x, { depth: 3, breakLength: Infinity }))).join(' ');
      LOGBUF.push({ id: ++logSeq, t: Date.now(), l: (lvl === 'log' || lvl === 'info') ? 'info' : lvl, m: redactLog(msg).slice(0, 1500) });
      if (LOGBUF.length > 800) LOGBUF.splice(0, LOGBUF.length - 800);
    } catch (e) {}
    orig(...a);
  };
});
const app = express();
app.use(express.json({ limit: '4mb' }));

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, x-admin-token, x-pub-token');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const ADMIN_ID = '7217447824';
const POSTBACK_TOKEN = process.env.POSTBACK_TOKEN || 'cash';

const offerConfig = {
  'Happy You': { installAmt: 0.1, trialAmt: 0, installBalance: false, trialBalance: true, installComment: 'Happy You Install', trialComment: 'Happy You Signup' }, // TODO: trialAmt me cashback amount daalo
  'Waves': { installAmt: 0.1, trialAmt: 3, installBalance: false, trialBalance: true, installComment: 'Waves Install', trialComment: 'Waves Signup' },
  'PolicyBazar': { installAmt: 0.1, trialAmt: 5, installBalance: false, trialBalance: true, installComment: 'PolicyBazar install', trialComment: 'PolicyBazar Register' },
  'Muthoot': { installAmt: 0.1, trialAmt: 15, installBalance: false, trialBalance: true, installComment: 'Muthoot Install', trialComment: 'Muthoot Register' },
  'QuickTv Fire': { installAmt: 0.1, trialAmt: 20, installBalance: false, trialBalance: true, installComment: 'QuickTv Install', trialComment: 'QuickTv Trail' },
  'Gyan Tv': { installAmt: 0.1, trialAmt: 15, installBalance: false, trialBalance: true, installComment: 'Gyan Install', trialComment: 'Gyan Trial' },
  'Bajaj Finserv': { installAmt: 0.1, trialAmt: 3, installBalance: false, trialBalance: true, installComment: 'BajajF Install', trialComment: 'BajajF Register' },
  'StoryTv Fire': { installAmt: 0.1, trialAmt: 20, installBalance: false, trialBalance: true, installComment: 'StoryTv Install', trialComment: 'StoryTv Trail' }
};

const rateLimitMap = {};
function rateLimit(ip, limit = 10, windowMs = 60000) {
  const now = Date.now();
  if (!rateLimitMap[ip]) rateLimitMap[ip] = [];
  rateLimitMap[ip] = rateLimitMap[ip].filter(t => now - t < windowMs);
  if (rateLimitMap[ip].length >= limit) return false;
  rateLimitMap[ip].push(now);
  return true;
}

async function fetchWithTimeout(url, options = {}, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function maskPhone(phone) {
  if (!phone || phone.length < 8) return phone;
  return phone.slice(0, 4) + '****' + phone.slice(-4);
}

function getTime() {
  return new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }).replace(',', '');
}

function getRequestId() {
  return Math.floor(10000 + Math.random() * 90000).toString();
}

function isValidUPI(upi) {
  return /^[a-zA-Z0-9._-]+@[a-zA-Z]+$/.test(upi);
}

function isValidIFSC(ifsc) {
  return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc.toUpperCase());
}

function sanitize(text) {
  if (!text) return '';
  return String(text).replace(/[<>]/g, '').trim().slice(0, 500);
}

// Telegram tak network kabhi kabhi timeout hota hai (ETIMEDOUT). Isliye: IPv4 pehle, zyada retry, aur fail hone par background queue me retry.
try { require('dns').setDefaultResultOrder('ipv4first'); } catch (e) {}
try { require('net').setDefaultAutoSelectFamilyAttemptTimeout(2500); } catch (e) {}
const sendQueue = [];
let sendQueueRunning = false;
async function sendTry(body) {
  // returns {ok, id, retry, wait}
  try {
    const res = await fetchWithTimeout(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (res.ok) { const data = await res.json(); return { ok: true, id: data.result?.message_id }; }
    let j = {}; try { j = await res.json(); } catch (e) {}
    if (res.status === 429) return { retry: true, wait: ((j.parameters && j.parameters.retry_after) || 3) * 1000 };
    if (res.status >= 500) return { retry: true, wait: 2000 };
    if (j.description && /parse entities/i.test(j.description) && body.parse_mode) { delete body.parse_mode; return { retry: true, wait: 0 }; }
    return { ok: false, retry: false, err: j.description || res.status };   // blocked / chat not found: retry bekar
  } catch (e) { return { retry: true, wait: 1500, err: e }; }
}
async function runSendQueue() {
  if (sendQueueRunning) return; sendQueueRunning = true;
  while (sendQueue.length) {
    const it = sendQueue[0];
    const r = await sendTry(it.body);
    if (r.ok || !r.retry) { sendQueue.shift(); continue; }
    it.tries++;
    if (it.tries >= 40) { sendQueue.shift(); console.error('sendMsg gave up after queue retries, chat', it.body.chat_id); continue; }
    await new Promise(r2 => setTimeout(r2, Math.min(30000, 3000 * it.tries)));
  }
  sendQueueRunning = false;
}
async function sendMsg(chat_id, text, keyboard) {
  const body = { chat_id, text, parse_mode: 'HTML' };
  if (keyboard) body.reply_markup = { keyboard, resize_keyboard: true };
  let last;
  for (let i = 0; i < 3; i++) {
    const r = await sendTry(body);
    if (r.ok) return r.id;
    if (!r.retry) return;
    last = r.err;
    await new Promise(r2 => setTimeout(r2, Math.max(r.wait || 0, 800 * (i + 1))));
  }
  console.error('sendMsg direct failed, background queue me daal diya:', last && last.message ? last.message : last);
  sendQueue.push({ body, tries: 0 }); runSendQueue();
}

async function editMsg(chat_id, message_id, text, inline_keyboard) {
  try {
    const body = { chat_id, message_id, text, parse_mode: 'HTML' };
    if (inline_keyboard !== undefined) body.reply_markup = { inline_keyboard };
    await fetchWithTimeout(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch(e) {}
}

async function sendInlineMsg(chat_id, text, inline_keyboard) {
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetchWithTimeout(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id, text, parse_mode: 'HTML', reply_markup: { inline_keyboard } })
      });
      if (res.ok) {
        const data = await res.json();
        return data.result?.message_id;
      }
    } catch(e) {
      await new Promise(r => setTimeout(r, 1000));
    }
  }
}

async function deleteMsg(chat_id, message_id) {
  try {
    await fetchWithTimeout(`https://api.telegram.org/bot${BOT_TOKEN}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id, message_id })
    });
  } catch(e) {}
}

async function answerAlert(callback_query_id, text) {
  await fetchWithTimeout(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id, text, show_alert: text ? true : false })
  });
}

async function dbGet(table, filter) {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
  });
  return res.json();
}

async function dbPost(table, data) {
  await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
    body: JSON.stringify(data)
  });
}

async function dbInsertReturn(table, row) {
  try {
    const r = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}`, { method: 'POST', headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=representation' }, body: JSON.stringify(row) });
    if (!r.ok) return null;
    const j = await r.json(); return Array.isArray(j) ? j[0] : j;
  } catch (e) { return null; }
}
async function dbPatch(table, filter, data) {
  await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: 'PATCH',
    headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
}


// ================= PAYMENT GATEWAY (AUTO PAYOUT) =================
const GW_BASE = 'https://pxqyeonymwlpiklfyjbb.supabase.co/functions/v1';
const GW_ID = process.env.GATEWAY_CLIENT_ID;
const GW_SECRET = process.env.GATEWAY_CLIENT_SECRET;
let WITHDRAW_COOLDOWN_HOURS = parseFloat(process.env.WITHDRAW_COOLDOWN_HOURS || '8');
let MIN_WITHDRAW = parseFloat(process.env.MIN_WITHDRAW || '10');
let AUTO_PAYOUT_ENABLED = true;
let WITHDRAW_ENABLED = true;
let MAINTENANCE = false;
let TRACK_CHANNEL = true, IP_CHECK = true, CAPTCHA_GLOBAL = true, NOTIFY_USERS = true;
let offerFlags = {};
let REFER_ENABLED = true, REFER_NEW_AMT = 0, REFER_REF_AMT = 0, REFER_CUSTOM = true;
const LANDING_BASE = process.env.LANDING_BASE || 'https://offer.cashflix.site/Offer/';
// Payment method ka single source: purane admin ka extra.paymentOptions (WALLET/UPI) pehle, warna mode.
const offerMode = name => {
  const f = offerFlags[name] || {};
  const po = String((f.extra && f.extra.paymentOptions) || '').toUpperCase();
  if (po === 'UPI') return 'upi';
  if (po === 'WALLET') return 'wallet';
  return f.mode === 'upi' ? 'upi' : 'wallet';
};
// Har offer ka mode aur extra.paymentOptions ek hi value dikhaye/chale (admin ka mode field = runtime ka asli mode)
const syncOfferFlags = () => {
  Object.keys(offerFlags).forEach(name => {
    const m = offerMode(name);
    offerFlags[name] = Object.assign({}, offerFlags[name], { mode: m });
    offerFlags[name].extra = Object.assign({}, offerFlags[name].extra, { paymentOptions: m === 'upi' ? 'UPI' : 'WALLET' });
  });
};
const offFlag = (name, k) => !(offerFlags[name] && offerFlags[name][k] === false);
// EarnMudra-style tracking link: agar link me {clickid} hai to wahi replace karo, warna purana ?param=click_id wala tareeka (backward compatible)
// Vercel wrapper (/c/<id>) ko asli affiliate URL dene ke liye; CLICK_SECRET dono taraf same hona chahiye
app.get('/internal/affurl', async (req, res) => {
  try {
    const secret = process.env.CLICK_SECRET || '';
    if (!secret || req.headers['x-click-secret'] !== secret) return res.status(403).json({ ok: false });
    const cid = String(req.query.cid || '');
    if (!/^[A-Za-z0-9]{8,40}$/.test(cid)) return res.status(404).json({ ok: false });
    let offerName = null;
    const c1 = await dbGet('clicks', 'click_id=eq.' + enc(cid) + '&select=offer_name&limit=1');
    if (Array.isArray(c1) && c1[0]) offerName = c1[0].offer_name;
    if (!offerName) { const c2 = await dbGet('upi_clicks', 'click_id=eq.' + enc(cid) + '&select=offer_name&limit=1'); if (Array.isArray(c2) && c2[0]) offerName = c2[0].offer_name; }
    const offer = offerName ? allOfferList().find(o => o.name === offerName) : null;
    if (!offer || !offer.link) return res.status(404).json({ ok: false });
    return res.json({ ok: true, url: buildAffUrl(offer, cid) });
  } catch (e) { console.error('AFFURL', e.message); return res.status(500).json({ ok: false }); }
});
function buildAffUrl(offer, click_id) {
  const link = offer.link || '';
  if (link.indexOf('{clickid}') >= 0) return link.split('{clickid}').join(encodeURIComponent(click_id));
  return link + (link.includes('?') ? '&' : '?') + (offer.param || 'p1') + '=' + encodeURIComponent(click_id);
}
// EarnMudra ke extra offer-settings — abhi sirf save/reload hote hain (landing/steps/tnc/telegram turant dikhte hain),
// caps/leadLimit/vpn/wifi/duplicate-check jaise kuch flags abhi sirf store hote hain, runtime enforcement alag se add karni hogi
function sanitizeOfferExtra(e) {
  const s = (v, max) => String(v == null ? '' : v).slice(0, max || 500);
  const n = v => { const x = parseFloat(v); return isNaN(x) ? 0 : x; };
  const b = v => v === true || v === 'yes' || v === 'true';
  return {
    logo: s(e.logo, 400),
    eventsMeta: Array.isArray(e.eventsMeta) ? e.eventsMeta.slice(0, 20).map(x => ({ id: s(x.id, 40), fakeName: s(x.fakeName, 60), sentence: s(x.sentence, 80), user: n(x.user), refer: n(x.refer), payMode: s(x.payMode, 20) || 'manual', cutback: n(x.cutback) })) : [],
    caps: n(e.caps),
    leadLimit: n(e.leadLimit),
    paymentOptions: s(e.paymentOptions, 40) || 'UPI',
    referAllowed: b(e.referAllowed),
    customPayout: b(e.customPayout),
    extraInputList: Array.isArray(e.extraInputList) ? e.extraInputList.slice(0, 10).map(f => ({ key: s(f.key, 30), label: s(f.label, 60), type: s(f.type, 20), required: !!f.required })) : [],
    steps: Array.isArray(e.steps) ? e.steps.slice(0, 15).map(x => s(x, 200)) : [],
    tnc: Array.isArray(e.tnc) ? e.tnc.slice(0, 15).map(x => s(x, 300)) : [],
    wifiWarn: b(e.wifiWarn),
    blockVpn: b(e.blockVpn),
    upiRepeat: b(e.upiRepeat), upiRepeatMax: n(e.upiRepeatMax),
    impsRepeat: b(e.impsRepeat), impsRepeatMax: n(e.impsRepeatMax),
    showTelegram: b(e.showTelegram),
    tgLink: s(e.tgLink, 200),
    theme: s(e.theme, 5) || '1',
    category: s(e.category, 40),
    expiresAt: e.expiresAt ? s(e.expiresAt, 40) : null
  };
}
let WITHDRAW_FEE = parseFloat(process.env.WITHDRAW_FEE || '0');
let AUTO_PAYOUT_MAX = parseFloat(process.env.AUTO_PAYOUT_MAX || '200');
let MAX_WITHDRAW_DAY = 0; // 0 = no daily cap
let IP_WHITELIST = []; // empty = allow all (no enforcement)
let UPI_BANNED = []; // upi_ids blocked from earning/payouts
let GATEWAY_URL = '', GATEWAY_SECRET = '', GATEWAY_ACTIVE = true;
let ADMIN_LIST = []; // display-only extra admin contacts; does NOT grant login access

function gwHeaders(extra = {}) {
  return { 'Content-Type': 'application/json', 'X-Client-Id': GW_ID, 'X-Client-Secret': GW_SECRET, ...extra };
}

async function dbPostOk(table, data) {
  try {
    const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}`, {
      method: 'POST',
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
      body: JSON.stringify(data)
    });
    if (!res.ok) { console.error('DB INSERT FAILED', table, res.status, await res.text()); return false; }
    return true;
  } catch (e) { console.error('DB INSERT ERROR', table, e.message); return false; }
}

async function dbPatchReturn(table, filter, data) {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: 'PATCH',
    headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
    body: JSON.stringify(data)
  });
  try { const j = await res.json(); return Array.isArray(j) ? j : []; } catch (e) { return []; }
}


// Withdraw ke beech 8 ghante ka gap. Cancelled withdraw gina nahi jata.
async function withdrawCooldownMsg(chat_id) {
  if (!WITHDRAW_ENABLED) return '<b>⏸ Withdrawals are temporarily paused. Please try again later.</b>';
  try {
    const last = await dbGet('withdrawals', `telegram_id=eq.${chat_id}&status=neq.cancelled&order=created_at.desc&limit=1&select=created_at`);
    if (!Array.isArray(last) || last.length === 0 || !last[0].created_at) return '';
    const waitMs = WITHDRAW_COOLDOWN_HOURS * 3600000 - (Date.now() - new Date(last[0].created_at).getTime());
    if (waitMs <= 0) return '';
    const h = Math.floor(waitMs / 3600000);
    const m = Math.ceil((waitMs % 3600000) / 60000);
    return `<b>⏳ You can withdraw again after ${h > 0 ? h + 'h ' : ''}${m}m.</b>`;
  } catch (e) { return ''; }
}

async function gwPayout(orderId, amount, upiId) {
  const res = await fetchWithTimeout(`${GW_BASE}/merchant-paynit-payout`, {
    method: 'POST',
    headers: gwHeaders({ 'X-Idempotency-Key': `idemp_${orderId}` }),
    body: JSON.stringify({ order_id: orderId, amount, payout_method: 'UPI', upi_id: upiId, note: 'CashFlix Withdrawal' })
  });
  let j = {}; try { j = await res.json(); } catch (e) {}
  console.log('GW PAYOUT', orderId, res.status, JSON.stringify(j));
  return { http: res.status, body: j };
}

async function gwStatus(orderId) {
  const res = await fetchWithTimeout(`${GW_BASE}/check-order-status`, {
    method: 'POST',
    headers: gwHeaders(),
    body: JSON.stringify({ order_id: orderId })
  });
  let j = {}; try { j = await res.json(); } catch (e) {}
  return { http: res.status, body: j };
}

function gwNorm(body) {
  const d = (body && body.data) ? body.data : (body || {});
  const st = String(d.status || body.status || '').toUpperCase();
  const utr = d.utr || d.rrn || body.utr || '';
  if (['SUCCESS', 'SUCCESSFUL', 'COMPLETED', 'PAID'].includes(st)) return { st: 'SUCCESS', utr };
  if (['FAILED', 'FAILURE', 'REJECTED', 'CANCELLED', 'CANCELED', 'REVERSED'].includes(st)) return { st: 'FAILED', utr };
  return { st: 'PROCESSING', utr };
}

// Settle once: only the call that flips processing -> final proceeds
async function settleWithdrawal(w, result, utr) {
  if (result === 'SUCCESS') {
    const rows = await dbPatchReturn('withdrawals', `request_id=eq.${w.request_id}&status=eq.processing`, { status: 'paid', utr: utr || null });
    if (!rows.length) return;
    await sendMsg(w.telegram_id, `<b>Your withdrawal request of ₹${parseFloat(w.amount).toFixed(2)} has been approved! ✅</b>`);
    await sendMsg(ADMIN_ID, `<b>✅ Auto payout done — ₹${parseFloat(w.amount).toFixed(2)} → ${w.upi_id}</b>\n<b>📊 Request ID: ${w.request_id}</b>${utr ? `\n<b>🧾 UTR: ${utr}</b>` : ''}`);
  } else {
    // gateway failed: keep the request pending so admin can retry / approve manually / cancel later (no refund, user not told)
    const rows = await dbPatchReturn('withdrawals', `request_id=eq.${w.request_id}&status=eq.processing`, { status: 'pending', order_id: null });
    if (!rows.length) return;
    await sendInlineMsg(ADMIN_ID, `<b>⚠️ Gateway payout failed — request is still pending</b>\n\n<b>📊 Request ID: ${w.request_id}</b>\n<b>💰 Amount: ₹${parseFloat(w.amount).toFixed(2)}</b>\n<b>💳 Payment: ${w.upi_id}</b>\n\n<b>Retry from the panel, or approve / cancel manually.</b>`,
      [[{ text: '✅ Approve', callback_data: `admin_approve_${w.request_id}` }, { text: '❌ Cancel', callback_data: `admin_cancel_${w.request_id}` }]]);
  }
}

// returns true if handled automatically (no manual admin buttons needed)
async function startAutoPayout(w, force) {
  try {
    if (!GW_ID || !GW_SECRET) return false;
    const upi = String(w.upi_id || '');
    if (!upi.includes('@') || upi.includes('|')) return false;
    if (!force && (!AUTO_PAYOUT_ENABLED || parseFloat(w.amount) > AUTO_PAYOUT_MAX)) return false;
    const payAmt = parseFloat((parseFloat(w.amount) - WITHDRAW_FEE).toFixed(2));
    if (payAmt <= 0) return false;
    const orderId = w.retry ? `ord_${w.request_id}_${Date.now().toString(36)}` : `ord_${w.request_id}`;
    const claimed = await dbPatchReturn('withdrawals', `request_id=eq.${w.request_id}&status=eq.pending`, { status: 'processing', order_id: orderId });
    if (!claimed.length) return false;
    const r = await gwPayout(orderId, payAmt, upi);
    const n = gwNorm(r.body);
    if (n.st === 'SUCCESS') await settleWithdrawal(w, 'SUCCESS', n.utr);
    else if (n.st === 'FAILED' || (r.http >= 400 && r.http < 500)) await settleWithdrawal(w, 'FAILED');
    // else PROCESSING / 5xx / timeout: leave to poller (idempotency key prevents double pay)
    return true;
  } catch (e) {
    console.error('AUTO PAYOUT ERROR:', e.message);
    return true; // already claimed as processing; poller will resolve
  }
}

setInterval(async () => {
  try {
    if (!GW_ID || !GW_SECRET) return;
    const list = await dbGet('withdrawals', `status=eq.processing&order_id=not.is.null&limit=50`);
    if (!Array.isArray(list)) return;
    for (const w of list) {
      try {
        const r = await gwStatus(w.order_id);
        const n = gwNorm(r.body);
        if (n.st === 'SUCCESS') await settleWithdrawal(w, 'SUCCESS', n.utr);
        else if (n.st === 'FAILED') await settleWithdrawal(w, 'FAILED');
        else if (r.http === 404) {
          const age = Date.now() - new Date(w.created_at || Date.now()).getTime();
          if (age > 10 * 60 * 1000) await settleWithdrawal(w, 'FAILED');
        }
      } catch (e) { console.error('POLL ERROR', w.order_id, e.message); }
    }
    const up = await dbGet('upi_payouts', `status=eq.processing&order_id=not.is.null&limit=100`);
    if (Array.isArray(up)) {
      const orders = {}; up.forEach(r => { orders[r.order_id] = r; });
      for (const oid of Object.keys(orders)) {
        try {
          const r = await gwStatus(oid), n = gwNorm(r.body), row = orders[oid];
          if (n.st === 'SUCCESS') await upiSettle(oid, 'SUCCESS', n.utr, row.upi_id);
          else if (n.st === 'FAILED') await upiSettle(oid, 'FAILED', '', row.upi_id);
          else if (r.http === 404 && Date.now() - new Date(row.created_at || Date.now()).getTime() > 10 * 60 * 1000) await upiSettle(oid, 'FAILED', '', row.upi_id);
        } catch (e) { console.error('UPI POLL ERROR', oid, e.message); }
      }
    }
  } catch (e) { console.error('POLLER ERROR', e.message); }
}, 60000);
// ================= END GATEWAY =================

const mainKeyboard = [['💰 Withdraw', '👤 Profile']];
const contactKeyboard = {
  keyboard: [[{ text: '📱 Share Contact', request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true
};
const userState = {};

setInterval(() => {
  const now = Date.now();
  for (const ip in rateLimitMap) {
    rateLimitMap[ip] = rateLimitMap[ip].filter(t => now - t < 60000);
    if (rateLimitMap[ip].length === 0) delete rateLimitMap[ip];
  }
  for (const chat_id in userState) {
    if (userState[chat_id]?.timestamp && now - userState[chat_id].timestamp > 30 * 60 * 1000) {
      delete userState[chat_id];
    }
  }
  console.log('Memory cleanup done ✅');
}, 30 * 60 * 1000);

app.post('/webhook', async (req, res) => {
  try {
    const { message, callback_query } = req.body;

    if (callback_query) {
      const chat_id = callback_query.from.id.toString();
      const data = callback_query.data;
      const message_id = callback_query.message?.message_id;

      if (data === 'set_upi') {
        await answerAlert(callback_query.id, '');
        const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
        if (users.length > 0 && users[0].upi_id) {
          await editMsg(chat_id, message_id,
            `<b>💸 UPI Details:</b>\n\n<b>UPI ID: ${users[0].upi_id}</b>`,
            [[{ text: '✏️ Update', callback_data: 'update_upi' }]]
          );
        } else {
          // ✅ UPI nahi hai to no details message
          await editMsg(chat_id, message_id,
            `<b>💸 UPI Details:\n\nNo Upi Details saved.</b>`,
            [[{ text: '✏️ Update', callback_data: 'update_upi' }]]
          );
        }

      } else if (data === 'update_upi') {
        await answerAlert(callback_query.id, '');
        userState[chat_id] = { state: 'set_upi', message_id: null, timestamp: Date.now() };
        await sendMsg(chat_id, `<b>Please enter your UPI ID (format: alphanumeric@alphabets)\n\nExample: john.doe@okaxis</b>`);

      } else if (data === 'set_bank') {
        await answerAlert(callback_query.id, '');
        const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
        if (users.length > 0 && users[0].bank_account) {
          await editMsg(chat_id, message_id,
            `<b>🏦 Bank Details:</b>\n\n<b>Account Number: ${users[0].bank_account}</b>\n<b>IFSC Code: ${users[0].bank_ifsc}</b>`,
            [[{ text: '✏️ Update', callback_data: 'update_bank' }]]
          );
        } else {
          // ✅ Bank nahi hai to no details message
          await editMsg(chat_id, message_id,
            `<b>🏦 Bank Details:\n\nNo bank details saved.</b>`,
            [[{ text: '✏️ Update', callback_data: 'update_bank' }]]
          );
        }

      } else if (data === 'update_bank') {
        await answerAlert(callback_query.id, '');
        userState[chat_id] = { state: 'set_bank_account', message_id: null, timestamp: Date.now() };
        await sendMsg(chat_id, `<b>Please enter your account number:</b>`);

      } else if (data === 'withdraw_upi') {
        await answerAlert(callback_query.id, '');
        const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
        if (users.length > 0) {
          const u = users[0];
          const cdMsg = await withdrawCooldownMsg(chat_id);
          if (cdMsg) { await sendMsg(chat_id, cdMsg, mainKeyboard); return res.send('OK'); }
          if (!u.upi_id) {
            // ✅ UPI nahi hai
            await editMsg(chat_id, message_id,
              `<b>💸 UPI Details:\n\nNo UPI saved.</b>`,
              [[{ text: '✏️ Update', callback_data: 'update_upi' }]]
            );
          } else if (parseFloat(u.balance) >= MIN_WITHDRAW) {
            userState[chat_id] = { state: 'withdraw_amount', method: 'upi', payment: u.upi_id, message_id, timestamp: Date.now() };
            await editMsg(chat_id, message_id, `<b>Please enter withdrawal amount (Minimum: ₹${MIN_WITHDRAW.toFixed(2)}):</b>`, []);
          } else {
            await sendMsg(chat_id, `<b>❌ Minimum ₹${MIN_WITHDRAW} Required To Withdraw!</b>`, mainKeyboard);
          }
        }

      } else if (data === 'withdraw_bank') {
        await answerAlert(callback_query.id, '');
        const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
        if (users.length > 0) {
          const u = users[0];
          const cdMsg = await withdrawCooldownMsg(chat_id);
          if (cdMsg) { await sendMsg(chat_id, cdMsg, mainKeyboard); return res.send('OK'); }
          if (!u.bank_account) {
            // ✅ Bank nahi hai
            await editMsg(chat_id, message_id,
              `<b>🏦 Bank Details:\n\nNo bank details saved.</b>`,
              [[{ text: '✏️ Update', callback_data: 'update_bank' }]]
            );
          } else if (parseFloat(u.balance) >= MIN_WITHDRAW) {
            userState[chat_id] = { state: 'withdraw_amount', method: 'bank', payment: `${u.bank_account} | ${u.bank_ifsc}`, message_id, timestamp: Date.now() };
            await editMsg(chat_id, message_id, `<b>Please enter withdrawal amount (Minimum: ₹${MIN_WITHDRAW.toFixed(2)}):</b>`, []);
          } else {
            await sendMsg(chat_id, `<b>❌ Minimum ₹${MIN_WITHDRAW} Required To Withdraw!</b>`, mainKeyboard);
          }
        }

      } else if (data === 'approve_withdraw') {
        await answerAlert(callback_query.id, '');
        // ✅ Turant delete karo
        if (message_id) await deleteMsg(chat_id, message_id);
        const state = userState[chat_id];
        if (state && state.state === 'withdraw_confirm') {
          const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
          if (users.length > 0) {
            const u = users[0];
            if (u.blocked === true) {
              await sendMsg(chat_id, `<b>❌ Your account is blocked. Please contact CashFlix support.</b>`, mainKeyboard);
              delete userState[chat_id];
              return res.send('OK');
            }
            const cdMsg = await withdrawCooldownMsg(chat_id);
            if (cdMsg) {
              await sendMsg(chat_id, cdMsg, mainKeyboard);
              delete userState[chat_id];
              return res.send('OK');
            }
            if (parseFloat(u.balance) < parseFloat(state.amount)) {
              await sendMsg(chat_id, `<b>❌ Insufficient balance!</b>`, mainKeyboard);
              delete userState[chat_id];
              return res.send('OK');
            }
            const now = getTime();
            const requestId = getRequestId();
            const newBal = r2(parseFloat(u.balance) - parseFloat(state.amount));
            await dbPost('withdrawals', { telegram_id: chat_id, amount: parseFloat(state.amount), upi_id: state.payment, status: 'pending', request_id: requestId });
            await dbPatch('users', `telegram_id=eq.${chat_id}`, { balance: newBal < 0 ? 0 : newBal });
            await sendInlineMsg(chat_id,
              `<b>⏳ Withdrawal Request Submitted for Menual Approval!</b>\n\n<b>📊 Request ID: ${requestId}</b>\n<b>💰 Amount: ₹${state.amount}</b>\n<b>📱 Method: ${state.method === 'upi' ? 'UPI' : 'Bank'}</b>\n<b>📅 Date: ${now}</b>`,
              [[{ text: '🔍 Check Status', callback_data: `status_${requestId}` }]]
            );
            const adminText = `<b>💸 New Withdraw Request!</b>\n\n<b>🧑 User: ${u.name}</b>\n<b>📱 Phone: ${u.phone}</b>\n<b>💰 Amount: ₹${state.amount}</b>\n<b>💳 Payment: ${state.payment}</b>\n<b>📅 Time: ${now}</b>\n<b>📊 Request ID: ${requestId}</b>`;
            const isUpiW = state.method === 'upi';
            const manualFeeNote = (isUpiW && WITHDRAW_FEE > 0) ? `\n\n<b>💵 Pay: ₹${Math.max(parseFloat(state.amount) - WITHDRAW_FEE, 0).toFixed(2)} (after ₹${WITHDRAW_FEE} fee)</b>` : '';
            const auto = await startAutoPayout({ request_id: requestId, telegram_id: chat_id, amount: parseFloat(state.amount), upi_id: state.payment });
            if (auto) {
              await sendMsg(ADMIN_ID, adminText + `\n\n<b>⚡ Auto payout via gateway ${WITHDRAW_FEE > 0 ? `(₹${(parseFloat(state.amount) - WITHDRAW_FEE).toFixed(2)} after ₹${WITHDRAW_FEE} fee)` : ''}</b>`);
            } else {
              await sendInlineMsg(ADMIN_ID, adminText + manualFeeNote,
                [[{ text: '✅ Approve', callback_data: `admin_approve_${requestId}` }, { text: '❌ Cancel', callback_data: `admin_cancel_${requestId}` }]]
              );
            }
            delete userState[chat_id];
          }
        }

      } else if (data === 'cancel_withdraw') {
        await answerAlert(callback_query.id, '');
        // ✅ Turant delete karo
        if (message_id) await deleteMsg(chat_id, message_id);
        delete userState[chat_id];
        await sendMsg(chat_id, `<b>❌ Withdrawal Cancelled!</b>`, mainKeyboard);

      } else if (data.startsWith('status_')) {
        const requestId = data.replace('status_', '');
        const withdrawals = await dbGet('withdrawals', `request_id=eq.${requestId}`);
        if (withdrawals.length > 0) {
          const w = withdrawals[0];
          if (w.telegram_id !== chat_id && chat_id !== ADMIN_ID) {
            await answerAlert(callback_query.id, '❌ Unauthorized!');
            return res.send('OK');
          }
          const statusEmoji = w.status === 'paid' ? '✅' : w.status === 'cancelled' ? '❌' : '🕐';
          const statusText = w.status === 'paid' ? 'Paid' : w.status === 'cancelled' ? 'Cancelled' : 'Pending';
          await answerAlert(callback_query.id, `Status: ${statusText} ${statusEmoji}`);
        }

      } else if (data.startsWith('admin_approve_')) {
        if (chat_id !== ADMIN_ID) {
          await answerAlert(callback_query.id, '❌ Unauthorized!');
          return res.send('OK');
        }
        const requestId = data.replace('admin_approve_', '');
        const withdrawals = await dbGet('withdrawals', `request_id=eq.${requestId}`);
        if (withdrawals.length > 0) {
          const w = withdrawals[0];
          if (w.status !== 'pending') {
            await answerAlert(callback_query.id, '⚠️ Already processed!');
            return res.send('OK');
          }
          await dbPatch('withdrawals', `request_id=eq.${requestId}`, { status: 'paid' });
          await editMsg(ADMIN_ID, message_id,
            `<b>💸 Withdraw Request</b>\n\n<b>📊 Request ID: ${requestId}</b>\n<b>💰 Amount: ₹${w.amount}</b>\n<b>💳 Payment: ${w.upi_id}</b>\n\n<b>✅ Approved</b>`, []
          );
          await sendMsg(w.telegram_id, `<b>Your withdrawal request of ₹${parseFloat(w.amount).toFixed(2)} has been approved! ✅</b>`);
          await answerAlert(callback_query.id, '✅ Approved!');
        }

      } else if (data.startsWith('admin_cancel_')) {
        if (chat_id !== ADMIN_ID) {
          await answerAlert(callback_query.id, '❌ Unauthorized!');
          return res.send('OK');
        }
        const requestId = data.replace('admin_cancel_', '');
        const withdrawals = await dbGet('withdrawals', `request_id=eq.${requestId}`);
        if (withdrawals.length > 0) {
          const w = withdrawals[0];
          if (w.status !== 'pending') {
            await answerAlert(callback_query.id, '⚠️ Already processed!');
            return res.send('OK');
          }
          await dbPatch('withdrawals', `request_id=eq.${requestId}`, { status: 'cancelled' });
          const users = await dbGet('users', `telegram_id=eq.${w.telegram_id}`);
          if (users.length > 0) {
            const refundBal = r2(parseFloat(users[0].balance) + parseFloat(w.amount));
            await dbPatch('users', `telegram_id=eq.${w.telegram_id}`, { balance: refundBal });
          }
          await editMsg(ADMIN_ID, message_id,
            `<b>💸 Withdraw Request</b>\n\n<b>📊 Request ID: ${requestId}</b>\n<b>💰 Amount: ₹${w.amount}</b>\n<b>💳 Payment: ${w.upi_id}</b>\n\n<b>❌ Cancelled</b>`, []
          );
          await sendMsg(w.telegram_id, `<b>❌ Your withdraw request failed. Please contact CashFlix support.</b>\n\n<b>💰 ₹${parseFloat(w.amount).toFixed(2)} has been refunded to your wallet!</b>`);
          await answerAlert(callback_query.id, '❌ Cancelled!');
        }

      } else {
        await answerAlert(callback_query.id, '');
      }

      return res.send('OK');
    }

    if (!message) return res.send('OK');
    const chat_id = message.chat.id.toString();
    const name = sanitize(message.from.first_name || 'User');

    if (message.contact) {
      const phone = message.contact.phone_number.replace(/\D/g, '').replace(/^91/, '');
      if (message.contact.user_id && message.contact.user_id.toString() !== chat_id) {
        await sendMsg(chat_id, `<b>❌ Please share your own contact only!</b>`);
        return res.send('OK');
      }
      const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
      if (users.length === 0) {
        const existing = await dbGet('users', `phone=eq.${phone}`);
        if (existing.length > 0) {
          await sendMsg(chat_id, `<b>❌ This phone number is already registered!</b>`);
          return res.send('OK');
        }
        await dbPost('users', { telegram_id: chat_id, name, phone, balance: 0, lifetime_earnings: 0 });
        await sendMsg(chat_id, `<b>✅ Registration successful! You can now use the bot.</b>`, mainKeyboard);
        await sendMsg(chat_id, `<b>👤 Profile</b>\n\n<b>🙌🏻 User: ${name} ⚡</b>\n<b>💰 Balance: ₹0.00</b>\n<b>🪢 Lifetime Earnings: ₹0.00</b>\n<b>📱 Phone: ${phone}</b>`, mainKeyboard);
      } else {
        await sendMsg(chat_id, `<b>✅ Already registered!</b>`, mainKeyboard);
      }
      return res.send('OK');
    }

    const text = message.text || '';

    if (text === '👤 Profile' || text === '💰 Withdraw') {
      delete userState[chat_id];
    }

    if (userState[chat_id]) {
      const state = userState[chat_id].state;
      const mid = userState[chat_id].message_id;

      if (state === 'set_upi') {
        if (isValidUPI(text)) {
          await dbPatch('users', `telegram_id=eq.${chat_id}`, { upi_id: text });
          delete userState[chat_id];
          await sendMsg(chat_id, `<b>✅ UPI ID updated successfully!</b>\n\n<b>💳 UPI ID: ${text}</b>`, mainKeyboard);
        } else {
          await sendMsg(chat_id, `<b>❌ Invalid UPI format! Please try again.\n\nExample: john.doe@okaxis</b>`);
        }
        return res.send('OK');

      } else if (state === 'set_bank_account') {
        if (/^\d{9,18}$/.test(text)) {
          userState[chat_id] = { state: 'set_bank_ifsc', account: text, message_id: null, timestamp: Date.now() };
          await sendMsg(chat_id, `<b>🏦 Please enter your IFSC code:</b>`);
        } else {
          await sendMsg(chat_id, `<b>❌ Invalid account number! Please enter again:</b>`);
        }
        return res.send('OK');

      } else if (state === 'set_bank_ifsc') {
        if (isValidIFSC(text)) {
          const account = userState[chat_id].account;
          await dbPatch('users', `telegram_id=eq.${chat_id}`, { bank_account: account, bank_ifsc: text.toUpperCase() });
          delete userState[chat_id];
          await sendMsg(chat_id, `<b>✅ Bank Details updated successfully!</b>\n\n<b>🏦 Account: ${account}</b>\n<b>📋 IFSC: ${text.toUpperCase()}</b>`, mainKeyboard);
        } else {
          await sendMsg(chat_id, `<b>❌ Invalid IFSC code format. Please enter a valid IFSC code (e.g., SBIN0001234). Please try again</b>`);
        }
        return res.send('OK');

      } else if (state === 'withdraw_amount') {
        const amt = parseFloat(text);
        const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
        if (users.length > 0) {
          const u = users[0];
          if (isNaN(amt) || amt < MIN_WITHDRAW) {
            await sendMsg(chat_id, `<b>❌ Minimum ₹${MIN_WITHDRAW} required!</b>`);
          } else if (amt > parseFloat(u.balance)) {
            await sendMsg(chat_id, `<b>❌ Insufficient balance!</b>`);
          } else {
            const method = userState[chat_id].method;
            const payment = userState[chat_id].payment;
            userState[chat_id] = { state: 'withdraw_confirm', amount: amt, method, payment, message_id: mid, timestamp: Date.now() };
            const confirmMsgId = await sendInlineMsg(chat_id,
              `<b>⚠️ Withdrawal Confirmation</b>\n\n<b>💰 Amount: ₹${amt}</b>\n<b>📱 Method: ${method === 'upi' ? 'UPI' : 'Bank'}</b>\n<b>💸 ${method === 'upi' ? 'UPI ID' : 'Bank'}: ${payment}</b>`,
              [[{ text: '✅ Confirm', callback_data: 'approve_withdraw' }, { text: '❌ Cancel', callback_data: 'cancel_withdraw' }]]
            );
            userState[chat_id].confirmMsgId = confirmMsgId;
            // ✅ 60 sec baad auto delete
            setTimeout(async () => {
              if (confirmMsgId) await deleteMsg(chat_id, confirmMsgId);
              if (userState[chat_id]?.state === 'withdraw_confirm') {
                delete userState[chat_id];
              }
            }, 60000);
          }
        }
        return res.send('OK');
      }
    }

    if (text === '/start') {
      const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
      if (users.length === 0) {
        await fetchWithTimeout(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id,
            text: `<b>👋 Welcome! To use this bot, please share your phone number:</b>`,
            parse_mode: 'HTML',
            reply_markup: contactKeyboard
          })
        });
      } else {
        const u = users[0];
        await sendMsg(chat_id, `<b>👤 Profile</b>\n\n<b>🧑 User: ${u.name} ⚡</b>\n<b>💰 Balance: ₹${parseFloat(u.balance).toFixed(2)}</b>\n<b>🔁 Lifetime Earnings: ₹${parseFloat(u.lifetime_earnings).toFixed(2)}</b>\n<b>📱 Phone: ${u.phone}</b>`, mainKeyboard);
      }

    } else if (text === '👤 Profile') {
      const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
      if (users.length > 0) {
        const u = users[0];
        await sendInlineMsg(chat_id,
          `<b>👤 Profile</b>\n\n<b>🙌🏻 User: ${u.name} ⚡</b>\n<b>💰 Balance: ₹${parseFloat(u.balance).toFixed(2)}</b>\n<b>🪢 Lifetime Earnings: ₹${parseFloat(u.lifetime_earnings).toFixed(2)}</b>\n<b>📱 Phone: ${u.phone}</b>`,
          [
            [{ text: '💸 UPI', callback_data: 'set_upi' }],
            [{ text: '🏦 Bank Details', callback_data: 'set_bank' }]
          ]
        );
      }

    } else if (text === '💰 Withdraw') {
      const users = await dbGet('users', `telegram_id=eq.${chat_id}`);
      if (users.length > 0) {
        const u = users[0];
        const cdMsg = await withdrawCooldownMsg(chat_id);
        if (u.blocked === true) {
          await sendMsg(chat_id, `<b>❌ Your account is blocked. Please contact CashFlix support.</b>`, mainKeyboard);
        } else if (cdMsg) {
          await sendMsg(chat_id, cdMsg, mainKeyboard);
        } else if (parseFloat(u.balance) < MIN_WITHDRAW) {
          await sendMsg(chat_id, `<b>❌ Minimum ₹${MIN_WITHDRAW} Required To Withdraw!</b>`, mainKeyboard);
        } else if (u.upi_id && u.bank_account) {
          await sendInlineMsg(chat_id,
            `<b>Choose Payment Method:</b>`,
            [[{ text: '💸 UPI Transfer', callback_data: 'withdraw_upi' }], [{ text: '🏦 Bank Transfer', callback_data: 'withdraw_bank' }]]
          );
        } else if (u.upi_id) {
          userState[chat_id] = { state: 'withdraw_amount', method: 'upi', payment: u.upi_id, timestamp: Date.now() };
          await sendMsg(chat_id, `<b>Please enter withdrawal amount (Minimum: ₹${MIN_WITHDRAW.toFixed(2)}):</b>`);
        } else if (u.bank_account) {
          userState[chat_id] = { state: 'withdraw_amount', method: 'bank', payment: `${u.bank_account} | ${u.bank_ifsc}`, timestamp: Date.now() };
          await sendMsg(chat_id, `<b>Please enter withdrawal amount (Minimum: ₹${MIN_WITHDRAW.toFixed(2)}):</b>`);
        } else {
          // ✅ Koi bhi method nahi hai
          await sendInlineMsg(chat_id,
            `<b>Choose Payment Method:</b>`,
            [[{ text: '💸 UPI Transfer', callback_data: 'withdraw_upi' }], [{ text: '🏦 Bank Transfer', callback_data: 'withdraw_bank' }]]
          );
        }
      }

    } else if (/^\/(.+?)\s+(on|of|off)\s+turnstile$/i.test(text) && chat_id === ADMIN_ID) {
      const m = text.match(/^\/(.+?)\s+(on|of|off)\s+turnstile$/i);
      const typed = m[1].trim();
      const turnOn = m[2].toLowerCase() === 'on';
      const found = allOfferList().find(o => o.name.toLowerCase() === typed.toLowerCase());
      if (!found) {
        await sendMsg(ADMIN_ID, `<b>❌ Offer nahi mila: ${typed}</b>\n\n<b>Available:</b> ${allOfferList().map(o => o.name).join(', ')}`);
      } else {
        const existing = await dbGet('offer_status', `offer_name=eq.${encodeURIComponent(found.name)}`);
        if (!Array.isArray(existing)) {
          await sendMsg(ADMIN_ID, `<b>❌ Database error. Supabase me ye SQL chalao:</b>\nALTER TABLE offer_status ADD COLUMN IF NOT EXISTS captcha BOOLEAN DEFAULT true;`);
        } else {
          let ok = false;
          if (existing.length > 0) {
            const rows = await dbPatchReturn('offer_status', `offer_name=eq.${encodeURIComponent(found.name)}`, { captcha: turnOn });
            ok = rows.length > 0;
          } else {
            await dbPost('offer_status', { offer_name: found.name, is_active: true, captcha: turnOn });
            const chk = await dbGet('offer_status', `offer_name=eq.${encodeURIComponent(found.name)}`);
            ok = Array.isArray(chk) && chk.length > 0;
          }
          if (ok) {
            await sendMsg(ADMIN_ID, turnOn ? `<b>🛡️ ${found.name} — Turnstile ON (captcha wapas aa gaya)</b>` : `<b>⚡ ${found.name} — Turnstile OFF (sirf Submit button)</b>`);
          } else {
            await sendMsg(ADMIN_ID, `<b>❌ Save nahi hua. Supabase me ye SQL chalao:</b>\nALTER TABLE offer_status ADD COLUMN IF NOT EXISTS captcha BOOLEAN DEFAULT true;`);
          }
        }
      }

    } else if (text.startsWith('/pause ') && chat_id === ADMIN_ID) {
      const offerName = text.replace('/pause ', '').trim();
      const existing = await dbGet('offer_status', `offer_name=eq.${encodeURIComponent(offerName)}`);
      if (existing.length > 0) {
        await dbPatch('offer_status', `offer_name=eq.${encodeURIComponent(offerName)}`, { is_active: false });
      } else {
        await dbPost('offer_status', { offer_name: offerName, is_active: false });
      }
      await sendMsg(ADMIN_ID, `<b>⏸️ ${offerName} — Paused Successfully!</b>`);

    } else if (text.startsWith('/resume ') && chat_id === ADMIN_ID) {
      const offerName = text.replace('/resume ', '').trim();
      const existing = await dbGet('offer_status', `offer_name=eq.${encodeURIComponent(offerName)}`);
      if (existing.length > 0) {
        await dbPatch('offer_status', `offer_name=eq.${encodeURIComponent(offerName)}`, { is_active: true });
      } else {
        await dbPost('offer_status', { offer_name: offerName, is_active: true });
      }
      await sendMsg(ADMIN_ID, `<b>▶️ ${offerName} — Resumed Successfully!</b>`);

    } else if (text === '/offers' && chat_id === ADMIN_ID) {
      const offers = await dbGet('offer_status', `order=offer_name.asc`);
      if (offers.length === 0) {
        await sendMsg(ADMIN_ID, `<b>📋 No offers configured yet!</b>`);
      } else {
        let msg = `<b>📋 Offer Status:</b>\n\n`;
        offers.forEach(o => {
          msg += `${o.is_active ? '▶️' : '⏸️'} <b>${o.offer_name}</b> — ${o.is_active ? 'Active' : 'Paused'}\n`;
        });
        await sendMsg(ADMIN_ID, msg);
      }

    } else if (text.startsWith('/paid ') && chat_id === ADMIN_ID) {
      const phone = text.split(' ')[1];
      const users = await dbGet('users', `phone=eq.${phone}`);
      if (users.length > 0) {
        const u = users[0];
        const withdrawals = await dbGet('withdrawals', `telegram_id=eq.${u.telegram_id}&status=eq.pending&order=created_at.desc&limit=1`);
        if (withdrawals.length > 0) {
          const w = withdrawals[0];
          await dbPatch('withdrawals', `id=eq.${w.id}`, { status: 'paid' });
          await sendMsg(u.telegram_id, `<b>Your withdrawal request of ₹${parseFloat(w.amount).toFixed(2)} has been approved! ✅</b>`);
          await sendMsg(ADMIN_ID, `<b>✅ Payment sent to ${u.name} (${u.phone}) — ₹${w.amount}</b>`);
        } else {
          await sendMsg(ADMIN_ID, `<b>❌ Koi pending withdrawal nahi mila ${phone} ke liye!</b>`);
        }
      } else {
        await sendMsg(ADMIN_ID, `<b>❌ User nahi mila: ${phone}</b>`);
      }
    }

  } catch(e) {
    console.error(e);
  }
  res.send('OK');
});

app.post('/click', async (req, res) => {
  try {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (!rateLimit(ip, 30, 60000)) return res.status(429).json({ success: false });
    const { click_id, offer_name } = req.body;
    if (!click_id || !offer_name) return res.json({ success: false });
    if (!/^[6-9]\d{9}[A-Za-z0-9]{0,30}$/.test(click_id)) return res.json({ success: false });
    console.log('CLICK RECEIVED:', { click_id, offer_name });
    await dbPost('clicks', { click_id, offer_name: sanitize(offer_name) });
    res.json({ success: true });
  } catch(e) {
    console.error(e);
    res.json({ success: false });
  }
});

app.get('/offer-status', async (req, res) => {
  try {
    const { offer } = req.query;
    if (!offer) return res.json({ is_active: true });
    const result = await dbGet('offer_status', `offer_name=eq.${encodeURIComponent(offer)}`);
    if (result.length > 0) {
      res.json({ is_active: result[0].is_active, captcha: result[0].captcha !== false });
    } else {
      res.json({ is_active: true });
    }
  } catch(e) {
    res.json({ is_active: true });
  }
});

// ================= SECURE OFFER ROUTING (CID + affiliate links stay on server) =================
// cid (public, in your shared link) -> offer key
const CID_MAP = {
  'TONG8X7K2': 'M',
  'BFNS9X3K1': 'bb',
  'STNS5X2K9': 'S',
  'HAPY7X4Q8': 'X'
};
// offer key -> real offer name (for tracking) + affiliate link (never sent to the browser source)
const OFFERS = {
  // param = click id ka parameter naam (p1, affsub, aff_sub, sub1 ... jo network bole)
  'M':  { name: 'Toing', param: 'p1', link: 'https://trackxmedia.swiftcashreward.com/go?cid=149&uid=249' },
  'bb': { name: 'bb',    param: 'p1', link: '' }, // TODO: apna affiliate link yaha daalo
  'S':  { name: 'S',     param: 'p1', link: '' }, // TODO: apna affiliate link yaha daalo
  'X':  { name: 'Happy You', param: 'sub_aff_id', link: 'https://publisher.apnacashy.site/c/?o=53&a=15' }
};

app.get('/route', (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  if (!rateLimit(ip, 60, 60000)) return res.status(429).json({ file: null });
  const key = cidToKey(String(req.query.cid || ''));
  res.json({ file: key || null });
});

const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET; // Cloudflare Turnstile secret key (Render env)
const TURNSTILE_SITEKEY = process.env.TURNSTILE_SITEKEY || '0x4AAAAAAFpbARXAqWUl1Tzl'; // public site key (widget ke liye)

app.get('/turnstile-key', (req, res) => res.json({ key: TURNSTILE_SITEKEY }));

async function verifyTurnstile(token, ip) {
  if (!TURNSTILE_SECRET) return true; // secret set nahi hai to verification skip
  if (!token) return false;
  try {
    const r = await fetchWithTimeout('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: TURNSTILE_SECRET, response: token, remoteip: ip })
    });
    const j = await r.json();
    return j.success === true;
  } catch (e) {
    console.error('TURNSTILE ERROR:', e.message);
    return false;
  }
}

app.post('/go', async (req, res) => {
  // debug: har /go ka result Render logs me (reject ka reason kya hai, wo pata chale)
  const _goJson = res.json.bind(res);
  res.json = (x) => {
    const bd = req.body || {};
    console.log('GO RESULT:', JSON.stringify({ click: String(bd.click_id || '').slice(0, 20), offer: bd.offer_key, hasUpi: !!bd.upi, success: !!(x && x.success), reason: (x && x.reason) || '' }));
    return _goJson(x);
  };
  try {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!rateLimit(ip, 30, 60000)) return res.status(429).json({ success: false, reason: 'rate_limited' });
    const { click_id, offer_key, cf_token } = req.body || {};
    const upiRaw = String((req.body || {}).upi || '').trim().toLowerCase();
    const refCode = String((req.body || {}).ref || '').trim().slice(0, 12);
    const emailRaw = String((req.body || {}).email || '').trim().toLowerCase().slice(0, 120);
    const goEmail = /^[\w.+\-]+@gmail\.com$/.test(emailRaw) ? emailRaw : '';
    const isUpi = !!upiRaw;
    if (isUpi && !UPI_RE.test(upiRaw)) return res.json({ success: false, reason: 'bad_upi' });
    if (isUpi && isUpiBanned(upiRaw)) return res.json({ success: false, reason: 'blocked' });
    if (MAINTENANCE) return res.json({ success: false, paused: true, reason: 'offer_paused' });
    const offer = getOfferByKey(offer_key);
    if (!offer) return res.json({ success: false, reason: 'unknown_offer_key_' + offer_key });
    if (!offer.link) return res.json({ success: false, reason: 'offer_link_empty' });
    if (offerMode(offer.name) === 'upi' && !isUpi) return res.json({ success: false, reason: 'upi_required' });
    if (offerMode(offer.name) !== 'upi' && isUpi) return res.json({ success: false, reason: 'wallet_only' });
    if (!click_id || !(isUpi ? /^upi\d{6,10}[a-z0-9]{3,12}$/.test(click_id) : /^[6-9]\d{9}[A-Za-z0-9]{0,30}$/.test(click_id))) return res.json({ success: false, reason: 'bad_click_id' });
    if (!isUpi) try {
      const bu = await dbGet('users', `phone=eq.${click_id.slice(0, 10)}&select=*`);
      if (Array.isArray(bu) && bu[0] && bu[0].blocked === true) return res.json({ success: false, reason: 'blocked' });
    } catch (e) {}
    let captchaOn = true;
    try {
      const st = await dbGet('offer_status', `offer_name=eq.${encodeURIComponent(offer.name)}`);
      if (Array.isArray(st) && st.length > 0 && st[0].is_active === false) return res.json({ success: false, paused: true, reason: 'offer_paused' });
      if (Array.isArray(st) && st.length > 0 && st[0].captcha === false) captchaOn = false;
    } catch (e) {}
    // EarnMudra-style extra settings (expiry, VPN block) — agar admin ne set kiya hai
    try {
      const ex = offerFlags[offer.name] && offerFlags[offer.name].extra;
      if (ex && ex.expiresAt && Date.now() > new Date(ex.expiresAt).getTime()) return res.json({ success: false, paused: true, reason: 'offer_expired' });
      if (ex && ex.blockVpn && ip) {
        try {
          const vr = await fetchWithTimeout(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=proxy,hosting`, {}, 2500);
          const vj = await vr.json();
          if (vj && (vj.proxy === true || vj.hosting === true)) return res.json({ success: false, reason: 'vpn_blocked' });
        } catch (e) { /* IP-reputation API fail ho to fail-open (user ko block mat karo) */ }
      }
    } catch (e) {}

    // 1) Human verification (Cloudflare Turnstile) - admin /<offer> off turnstile se band ho sakta hai
    if (captchaOn && CAPTCHA_GLOBAL && !(await verifyTurnstile(cf_token, ip))) return res.json({ success: false, reason: 'verify_failed' });

    // UPI system: alag tables (upi_clicks / upi_events), wallet ke clicks/conversions me kuch nahi jata
    if (isUpi) {
      if (ip && IP_CHECK && offFlag(offer.name, 'ip')) {
        const prevU = await dbGet('upi_clicks', `ip=eq.${encodeURIComponent(ip)}&offer_name=eq.${encodeURIComponent(offer.name)}&select=click_id&limit=1`);
        if (Array.isArray(prevU) && prevU.length > 0) return res.json({ success: false, reason: 'ip_used' });
      }
      const okU = await upiRegisterClick(click_id, upiRaw, offer.name, offFlag(offer.name, 'refer') ? refCode : '', ip, goEmail);
      if (!okU) return res.json({ success: false, reason: 'upi_setup_missing' });
      const affU = buildAffUrl(offer, click_id);
      return res.json({ success: true, url: '/c/' + encodeURIComponent(click_id) });
    }
    // 2) Ek IP se ek offer sirf ek baar
    let ipColumnOk = false;
    if (ip && IP_CHECK && offFlag(offer.name, 'ip')) {
      const prev = await dbGet('clicks', `ip=eq.${encodeURIComponent(ip)}&offer_name=eq.${encodeURIComponent(offer.name)}&select=click_id&limit=1`);
      if (Array.isArray(prev)) {
        ipColumnOk = true;
        if (prev.length > 0) return res.json({ success: false, reason: 'ip_used' });
      } else {
        console.error('IP CHECK FAILED (clicks.ip column missing?):', JSON.stringify(prev));
      }
    }

    const row = { click_id, offer_name: offer.name };
    if (ipColumnOk) row.ip = ip;
    if (goEmail) row.email = goEmail;
    let saved = await dbPostOk('clicks', row);
    if (!saved && row.email) { delete row.email; saved = await dbPostOk('clicks', row); }
    if (!saved) saved = await dbPostOk('clicks', row);
    if (!saved) return res.json({ success: false, reason: 'save_failed_try_again' });
    await mirrorWalletClick(click_id, offer.name, ip, goEmail);
    const affiliate = buildAffUrl(offer, click_id);
    res.json({ success: true, url: '/c/' + encodeURIComponent(click_id) });
  } catch (e) {
    console.error('GO ERROR:', e);
    res.json({ success: false, reason: 'server_error' });
  }
});
// ================= END SECURE OFFER ROUTING =================


// ================= UPI MODE (UPI se offer, paise manual payout) + REFER =================
const UPI_RE = /^[a-z0-9._-]{2,40}@[a-z][a-z0-9]{1,30}$/;
const maskUpi = u => { u = String(u || ''); const [a, b] = u.split('@'); return a ? (a.slice(0, 2) + '•'.repeat(Math.max(1, Math.min(5, a.length - 2))) + (a.length > 3 ? a.slice(-1) : '') + '@' + (b || '')) : u; };
const refCodeOf = upi => require('crypto').createHash('sha1').update('cfref|' + String(upi).toLowerCase()).digest('hex').slice(0, 7).toUpperCase();
async function upiEnsureUser(upi) {
  const code = refCodeOf(upi);
  const e = encodeURIComponent(upi);
  const ex = await dbGet('upi_users', `upi_id=eq.${e}&select=upi_id,code&limit=1`);
  if (Array.isArray(ex) && ex[0]) {
    if (ex[0].code !== code) await dbPatch('upi_users', `upi_id=eq.${e}`, { code });   // keep code = hash so links always match
    return code;
  }
  let ok = await dbPostOk('upi_users', { upi_id: upi, code });
  if (!ok) ok = await dbUpsert('upi_users', { upi_id: upi, code }, 'upi_id');
  if (!ok) console.error('UPI USER SAVE FAILED — check upi_users table (upi_id primary key, code text unique)', upi);
  return code;
}
// Wallet click ko UPI tables me bhi dikhao (identifier = mobile@wallet), taaki UPI reports/clicks me wallet bhi aaye
async function mirrorWalletClick(click_id, offerName, ip, email) {
  try {
    const base = { click_id, upi_id: String(click_id).slice(0, 10) + '@wallet', offer_name: offerName, ref_code: null, ip: ip || null };
    if (!(email && await dbPostOk('upi_clicks', Object.assign({}, base, { email })))) await dbPostOk('upi_clicks', base);
  } catch (e) { console.error('WALLET MIRROR CLICK', e.message); }
}
async function upiRegisterClick(click_id, upi, offerName, refCode, ip, email) {
  await upiEnsureUser(upi);
  if (email) { if (await dbPostOk('upi_clicks', { click_id, upi_id: upi, offer_name: offerName, ref_code: refCode || null, ip: ip || null, email })) return true; }
  // refer split ab har click/event par apply hota hai (ek UPI baar-baar refer ho sakti hai) — ref_code seedha click ke saath save karte hain
  let ok = await dbPostOk('upi_clicks', { click_id, upi_id: upi, offer_name: offerName, ref_code: refCode || null, ip: ip || null });
  if (!ok) ok = await dbPostOk('upi_clicks', { click_id, upi_id: upi, offer_name: offerName, ref_code: refCode || null });
  if (!ok) return false;
  if (!refCode) console.log('REFER: no ref code sent on this click (normal link, or old landing page not yet re-uploaded)', click_id);
  return true;
}
async function upiReferTrigger(upi, click_id, amount, offerName, refCode, eventName) {
  const none = { note: '', offerAmt: null, ref: null };
  if (!REFER_ENABLED || (offerName && !offFlag(offerName, 'refer')) || !refCode) return none;
  try {
    const r = await dbGet('upi_users', `code=eq.${encodeURIComponent(refCode.toUpperCase())}&select=upi_id&limit=1`);
    if (!Array.isArray(r) || !r[0]) { console.log('REFER: code not found in upi_users ->', refCode); return none; }
    const ref = r[0].upi_id;
    const fixedRef = evReferFixed(offerName, eventName);
    // fixed split: total = user amount + refer amount, default friend = user amount; custom (refer_new) se friend ka hissa badal sakta hai
    const tot = fixedRef !== null ? r2(amount + fixedRef) : r2(amount);
    let NEW = fixedRef !== null ? r2(amount) : defFriend(tot);
    if (REFER_CUSTOM) {
      const ru = await dbGet('upi_users', `upi_id=eq.${encodeURIComponent(ref)}&select=refer_new&limit=1`);
      const cn = Array.isArray(ru) && ru[0] ? ru[0].refer_new : null;
      if (cn !== null && cn !== undefined && cn !== '' && Number(cn) >= 0) NEW = r2(Math.min(tot, Number(cn)));
    }
    const REF = r2(tot - NEW);
    if (REF > 0) await dbPostOk('upi_payouts', { upi_id: ref, click_id, offer_name: 'Refer bonus', event: 'friend ' + maskUpi(upi), amount: REF, kind: 'refer_ref', status: 'pending' });
    // sirf history/listing ke liye record — har refer yahan naya row banata hai, pehle wali "sirf 1 baar" wali rok nahi hai
    await dbPostOk('referrals', { referred_upi: upi, referrer_upi: ref, offer_name: offerName, status: 'rewarded', rewarded_at: new Date().toISOString() });
    return { note: '', offerAmt: NEW, ref: { upi: ref, amt: REF } };
  } catch (e) { console.error('REFER ERROR', e.message); return none; }
}
const maskId = u => { const a = String(u || ''); if (a.length >= 9) return a.slice(0, 4) + '****' + a.slice(-4); if (a.length >= 5) return a.slice(0, 2) + '****' + a.slice(-2); return a.slice(0, 1) + '****'; };
const istStamp = t => new Date(new Date(t).getTime() + 19800000).toISOString().replace('T', ' ').slice(0, 19);
const INSTALL_EVS = ['web', 'initial', 'install', 'e1', 'default'];
const TRIAL_EVS = ['trial', 'purchase', 'e2', 'gold_buy', 'signup', 'register', 'registration', 'deposit', 'af_subscribe'];
const MAIL_FROM = process.env.MAIL_FROM || 'Cashflix <onboarding@resend.dev>';
async function sendMail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) { console.log('MAIL SKIPPED: RESEND_API_KEY env missing'); return false; }
  try {
    const r = await fetchWithTimeout('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + process.env.RESEND_API_KEY },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, html })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) console.error('MAIL FAILED', r.status, JSON.stringify(j).slice(0, 200));
    return r.ok;
  } catch (e) { console.error('MAIL ERROR', e.message); return false; }
}
// offer ke gear setting (trackMail on + event list) ke hisaab se user ke Gmail par tracking mail; postback ka response pehle hi ja chuka hota hai
function maybeTrackMail(offerName, eventName, email, amount, clickId) {
  try {
    if (!email) return;
    const ex = (offerFlags[offerName] || {}).extra || {};
    if (ex.trackMail !== true) return;
    const en = String(eventName || '').toLowerCase();
    const list = Array.isArray(ex.trackMailEvents) ? ex.trackMailEvents : [];
    const hit = list.find(x => String((x && x.name) || x || '').toLowerCase() === en);
    if (!hit) return;
    const amt = Number(amount) > 0 ? String(amount) : '';
    const sub = (typeof hit === 'object' && hit.subject) ? String(hit.subject) : (offerName + ': ' + en.toUpperCase() + ' tracked');
    const tpl = (typeof hit === 'object' && hit.message) ? String(hit.message) : '{OFFER} - {EVENT} tracked. Amount: ₹{AMOUNT}';
    const fill = t => t.replace(/\{\s*event\s*\}/gi, en.toUpperCase()).replace(/\{\s*offer\s*\}/gi, offerName).replace(/\{\s*amount\s*\}/gi, amt);
    const html = '<div style="font-family:Arial,sans-serif;font-size:15px;color:#222;line-height:1.6">' + escHtml(fill(tpl)).replace(/\n/g, '<br>') + '</div>';
    sendMail(email, fill(sub), html);
  } catch (e) {}
}

async function upiPostback(click_id, event, q) {
  const uc = await dbGet('upi_clicks', `click_id=eq.${encodeURIComponent(click_id)}&select=upi_id,offer_name,created_at,ref_code,email&limit=1`);
  if (!Array.isArray(uc) || !uc[0]) { console.log('UPI POSTBACK: click nahi mila', click_id); return; }
  const upi = uc[0].upi_id, offer = uc[0].offer_name;
  const config = offerCfgByName(offer) || (hiddenNames.has(offer) ? null : offerConfig[offer]) || { events: [] };
  const eventName = String(event || '').trim().toLowerCase();
  let amount = 0, addBalance = true, auto = false;
  const ev = Array.isArray(config.events) ? config.events.find(e => String(e.name).toLowerCase() === eventName) : null;
  if (ev) { amount = r2(parseFloat(ev.amount) || 0); addBalance = ev.balance !== false; auto = ev.auto === true; }
  else if (['web', 'initial', 'install', 'e1', 'default'].includes(eventName)) { amount = config.installAmt || 0; addBalance = config.installBalance; }
  else if (['trial', 'purchase', 'e2', 'gold_buy', 'signup', 'register', 'registration', 'deposit', 'af_subscribe'].includes(eventName)) { amount = config.trialAmt || 0; addBalance = config.trialBalance; }
  else { amount = r2(parseFloat(q.amount || 0)); }
  const dup = await dbGet('upi_events', `click_id=eq.${encodeURIComponent(click_id)}&event=eq.${encodeURIComponent(event)}&select=click_id&limit=1`);
  if (Array.isArray(dup) && dup.length > 0) { console.log('UPI DUPLICATE POSTBACK IGNORED:', click_id, event); return; }
  if (!(await dbPostOk('upi_events', { click_id, upi_id: upi, offer_name: offer, event, amount }))) { console.error('UPI EVENT SAVE FAILED', click_id); return; }
  maybeTrackMail(offer, eventName, uc[0].email || '', amount, click_id);
  // EarnMudra-style per-event Cutback % — kuch % leads randomly cut (payout void) fraud/margin control ke liye
  let cutHit = false;
  try {
    const ofx = (offerFlags[offer] || {}).extra || {};
    const evMeta = Array.isArray(ofx.eventsMeta) ? ofx.eventsMeta.find(m => String(m.id || '').toLowerCase() === eventName) : null;
    if (evMeta && parseFloat(evMeta.cutback) > 0 && Math.random() * 100 < parseFloat(evMeta.cutback)) cutHit = true;
  } catch (e) {}
  const pay = addBalance && amount > 0 && !cutHit;
  let payAmt = amount, rr = { ref: null };
  if (pay) {
    rr = await upiReferTrigger(upi, click_id, amount, offer, uc[0].ref_code, eventName);
    if (rr.offerAmt !== null) payAmt = rr.offerAmt;
    if (payAmt > 0) await dbPostOk('upi_payouts', { upi_id: upi, click_id, offer_name: offer, event, amount: payAmt, kind: 'offer', status: 'pending' });
  }
  // automatic payment (per event switch)
  let userPay = 'Pending', referPay = 'Pending';
  if (pay && auto) {
    if (payAmt > 0) { try { const r1 = await upiPayNow(upi, '&click_id=eq.' + enc(click_id) + '&kind=eq.offer'); userPay = r1.paid ? 'Success' : 'Processing'; } catch (e) { userPay = 'Failed'; console.error('AUTO PAY USER', e.message); } }
    if (rr.ref && rr.ref.amt > 0) { try { const r2_ = await upiPayNow(rr.ref.upi, '&click_id=eq.' + enc(click_id) + '&kind=eq.refer_ref'); referPay = r2_.paid ? 'Success' : 'Processing'; } catch (e) { referPay = 'Failed'; console.error('AUTO PAY REFER', e.message); } }
  }
  const now = new Date().toISOString(), run = istStamp(uc[0].created_at || now), trk = istStamp(now);
  // message mein {EVENT} placeholder ho to asli event ka naam use karo (raw placeholder SMS mein nahi jana chahiye)
  const evMsg = ev && ev.message && !/\{\s*event\s*\}/i.test(ev.message) ? ev.message : '';
  const EV = String(evMsg || event || '').toUpperCase();
  let msg;
  if (!(pay && payAmt > 0)) {
    msg = `<b>Confirmation Conversation Count 💝</b>\n\n<b>🎁 Offer Name - ${escHtml(offer)}</b>\n\n<b>User Id : ${escHtml(maskId(upi))}</b>\n<b>🥳 ${escHtml(EV)} - Success</b>\n\n<b>Run Time - ${run}</b>\n<b>Track Time - ${trk}</b>\n\n<b>Powered By - Cashflix</b>`;
  } else {
    msg = `<b>Conversation Count 💝</b>\n\n<b>🎁 Offer Name - ${escHtml(offer)}</b>\n\n<b>User Id : ${escHtml(maskId(upi))}</b>\n<b>User Amount : ₹${fmtAmt(payAmt)}</b>\n<b>🥳 User Payment : Success</b>` +
      (rr.ref ? `\n\n<b>Refer Id : ${escHtml(maskId(rr.ref.upi))}</b>\n<b>Refer Amount : ₹${fmtAmt(rr.ref.amt)}</b>\n<b>🥳 Refer Payment : Success</b>` : '') +
      `\n\n<b>Run Time - ${run}</b>\n<b>Track Time - ${trk}</b>\n\n<b>Powered By - Cashflix</b>`;
  }
  if (TRACK_CHANNEL && offFlag(offer, 'track')) await sendMsg(CHAT_ID, msg);
}

// ---- public tracker (user enters UPI and sees status) ----
function offerPayout(name) {
  const c = offerCfgByName(name) || {};
  let m = 0;
  (Array.isArray(c.events) ? c.events : []).forEach(e => { if (e.balance !== false) m = Math.max(m, parseFloat(e.amount) || 0); });
  if (!m) m = Math.max(c.installBalance ? (c.installAmt || 0) : 0, c.trialBalance ? (c.trialAmt || 0) : 0);
  return r2(m);
}
const defFriend = tot => (REFER_NEW_AMT > 0 ? r2(Math.min(REFER_NEW_AMT, tot)) : r2(tot / 2));   // default friend share (0 = half)
const referShare = () => true;   // refer hamesha offer ke payout me se split hota hai
// Admin me event ka "Refer ₹" set ho to split fixed: friend = event ka user amount, referrer = refer amount, total = dono ka sum
function evReferFixed(offerName, eventName) {
  const ofx = (offerFlags[offerName] || {}).extra || {};
  const m = Array.isArray(ofx.eventsMeta) ? ofx.eventsMeta.find(x => String(x.id || '').toLowerCase() === String(eventName || '').toLowerCase()) : null;
  const r = m ? parseFloat(m.refer) : 0;
  return r > 0 ? r2(r) : null;
}
function offerReferFixed(offerName) {   // display ke liye: sabse bade payout wale event ka split
  const c = offerCfgByName(offerName) || {};
  let best = null;
  (Array.isArray(c.events) ? c.events : []).forEach(e => { if (e.balance === false) return; const a = parseFloat(e.amount) || 0; if (!best || a > best.amount) best = { name: e.name, amount: a }; });
  if (!best) return null;
  const ref = evReferFixed(offerName, best.name);
  return ref === null ? null : { friend: r2(best.amount), ref, tot: r2(best.amount + ref) };
}
const logoOf = n => (((offerFlags[n] || {}).extra || {}).logo) || '';
app.get('/upi/offers', (req, res) => {
  if (!rateLimit('upioff:' + reqIp(req), 60, 60000)) return res.status(429).json({ ok: false });
  const list = allOfferList().filter(o => o.link && offerMode(o.name) === 'upi').map(o => ({ name: o.name, cid: o.cid, payout: offerPayout(o.name) }));
  const q = String(req.query.cid || '').toLowerCase();
  const mo = q ? allOfferList().find(o => String(o.cid || '').toLowerCase() === q) : null;
  const match = mo ? { name: mo.name, cid: mo.cid, payout: offerPayout(mo.name), upi: !!mo.link && offerMode(mo.name) === 'upi', refer: offFlag(mo.name, 'refer'), logo: logoOf(mo.name) } : null;
  // event me refer amount set hai to fixed split (user + refer = total), warna purana share/slider wala
  const fxM = mo ? offerReferFixed(mo.name) : null;
  const referCfg = fxM ? { enabled: REFER_ENABLED, custom: REFER_CUSTOM, share: false, new_amt: fxM.friend, ref_amt: fxM.ref } : { enabled: REFER_ENABLED, custom: REFER_CUSTOM, share: true, default_new: REFER_NEW_AMT };
  res.json({ ok: true, offers: list, match, refer: referCfg });
});
// ---- Dynamic public offer landing page data (for the single reusable offer.html) ----
// Live status (install / trial / payment) - lending page isi se poll karta hai
app.get('/track/status', async (req, res) => {
  try {
    if (!rateLimit('trk:' + reqIp(req), 120, 60000)) return res.status(429).json({ ok: false, error: 'rate_limited' });
    const id = String(req.query.click_id || '').trim();
    if (!/^[A-Za-z0-9]{4,40}$/.test(id)) return res.json({ ok: false, error: 'bad_click_id' });
    const e = encodeURIComponent(id);
    const isU = id.startsWith('upi');
    let evs = isU ? await dbGet('upi_events', 'click_id=eq.' + e + '&select=event,amount') : await dbGet('conversions', 'click_id=eq.' + e + '&select=event,amount');
    if (!Array.isArray(evs)) evs = [];
    let paid = [];
    if (isU) { const p = await dbGet('upi_payouts', 'click_id=eq.' + e + '&kind=eq.offer&select=status,amount'); if (Array.isArray(p)) paid = p; }
    const names = evs.map(x => String(x.event || '').toLowerCase());
    const install = names.some(n => INSTALL_EVS.includes(n));
    const trial = names.some(n => TRIAL_EVS.includes(n));
    let payment = null;
    if (isU) {
      if (paid.some(p => p.status === 'paid')) payment = 'done';
      else if (paid.some(p => p.status === 'failed')) payment = 'failed';
      else if (paid.some(p => ['pending', 'processing'].includes(p.status))) payment = 'processing';
    } else if (evs.some(x => Number(x.amount) > 0)) payment = 'done';
    const done_events = [...new Set(names)];
    res.json({ ok: true, install, trial, payment, done_events });
  } catch (e) { console.error('TRACK STATUS', e.message); res.json({ ok: false, error: 'server_error' }); }
});
function offerEventLabels(name) {
  const c = offerCfgByName(name) || offerConfig[name] || {};
  const out = {};
  (Array.isArray(c.events) ? c.events : []).forEach(e => { const n = String(e.name || '').toLowerCase(); if (n) out[n] = String(e.message || '').trim() || e.name; });
  return out;
}
function offerEventNames(name) {
  const c = offerCfgByName(name) || offerConfig[name] || {};
  return (Array.isArray(c.events) ? c.events : []).map(e => String(e.name || '').toLowerCase()).filter(Boolean);
}
// Lending page ka about / terms / cashback time — admin gear box se set hota hai, khali ho to default
const CONTENT_DEFAULT = {
  about: 'Complete the steps below on the partner app and get your cashback on the ID you entered.',
  cbTerms: 'Cashback on completing the offer steps.',
  importantInfo: 'Missing Cashback :- Not Accepted\nPlease Send Cashback Related Queries At support@cashflix.site And Not The Partner App.',
  confirmValue: 8, confirmUnit: 'Days'
};
function cUnit(v) { return v === 'Hours' ? 'Hours' : (v === 'Minutes' ? 'Minutes' : 'Days'); }
function offerContentOf(name) {
  const c = ((offerFlags[name] || {}).extra || {}).content || {};
  return {
    about: typeof c.about === 'string' ? c.about : CONTENT_DEFAULT.about,
    cbTerms: typeof c.cbTerms === 'string' ? c.cbTerms : CONTENT_DEFAULT.cbTerms,
    importantInfo: CONTENT_DEFAULT.importantInfo,
    confirmValue: Number.isFinite(Number(c.confirmValue)) && c.confirmValue !== '' && c.confirmValue != null ? Number(c.confirmValue) : CONTENT_DEFAULT.confirmValue,
    confirmUnit: cUnit(c.confirmUnit)
  };
}
app.get('/upi/offer-page', async (req, res) => {
  try {
    if (!rateLimit('upiop:' + reqIp(req), 60, 60000)) return res.status(429).json({ ok: false, error: 'rate_limited' });
    const cid = String(req.query.cid || '').trim();
    if (!cid) return res.json({ ok: false, error: 'missing_cid' });
    const key = cidToKey(cid);
    const offer = key ? getOfferByKey(key) : null;
    if (!offer || !offer.link) return res.json({ ok: false, error: 'not_found' });
    const fl = offerFlags[offer.name] || {};
    const ex = fl.extra || {};
    const payout = offerPayout(offer.name);
    let statusRow = null;
    try { statusRow = await dbGet('offer_status', `offer_name=eq.${encodeURIComponent(offer.name)}`); } catch (e) {}
    const row = Array.isArray(statusRow) && statusRow[0] ? statusRow[0] : null;
    let is_active = row ? row.is_active !== false : true;
    const captcha = row ? row.captcha !== false : true;
    if (ex.expiresAt && Date.now() > new Date(ex.expiresAt).getTime()) is_active = false;
    const LND = fl.landing || {};
    const lsteps = [LND.s1, LND.s2, LND.s3].map(x => String(x || '').trim()).filter(Boolean).map(x => x.split('{amt}').join(String(payout)));
    const steps = lsteps.length ? lsteps : (Array.isArray(ex.steps) && ex.steps.length ? ex.steps.slice(0, 10) : ['Enter your UPI ID & Submit.', 'Complete the ' + offer.name + ' steps shown next.', 'Get your cashback credited.']);
    // payment options: mode se hamesha match karo (wallet offer par WALLET, UPI offer par UPI)
    const payOpts = offerMode(offer.name) === 'wallet' ? ['WALLET'] : String(ex.paymentOptions || 'UPI').split(',').map(s => s.trim().toUpperCase()).filter(p => p && p !== 'WALLET');
    res.json({
      ok: true, name: offer.name, key: offer.key, cid: offer.cid, payout,
      logo: ex.logo || '', steps, is_active, captcha, content: offerContentOf(offer.name),
      refer_enabled: !!offFlag(offer.name, 'refer'),
      show_telegram: ex.showTelegram !== false && !!ex.tgLink, tg_link: ex.tgLink || '',
      payment_options: payOpts.length ? payOpts : ['UPI'],
      wifi_warn: !!ex.wifiWarn,
      mode: offerMode(offer.name),
      collect_mail: ex.collectMail !== false, show_tracker: ex.showTracker !== false,
      events: offerEventNames(offer.name), labels: offerEventLabels(offer.name)
    });
  } catch (e) { console.error('UPI OFFER-PAGE', e.message); res.json({ ok: false, error: 'server_error' }); }
});
app.get('/upi/track', async (req, res) => {
  try {
    if (!rateLimit('upitr:' + reqIp(req), 25, 60000)) return res.status(429).json({ ok: false, error: 'Too many attempts, please wait a moment' });
    const upi = String(req.query.upi || '').trim().toLowerCase();
    if (!UPI_RE.test(upi)) return res.json({ ok: false, error: 'Enter a valid UPI ID (name@bank)' });
    const e = encodeURIComponent(upi);
    const cidQ = String(req.query.cid || '').trim().toLowerCase();
    const offQ = cidQ ? allOfferList().find(o => String(o.cid || '').toLowerCase() === cidQ) || null : null;
    const dOk = x => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
    const fromD = dOk(req.query.from) ? new Date(req.query.from + 'T00:00:00+05:30').getTime() : 0;
    const toD = dOk(req.query.to) ? new Date(req.query.to + 'T23:59:59.999+05:30').getTime() : 0;
    const inR = t => { const x = new Date(t).getTime(); return (!fromD || x >= fromD) && (!toD || x <= toD); };
    const [clicks, conv, pays, refs, me, subs] = await Promise.all([
      dbGet('upi_clicks', `upi_id=eq.${e}&select=click_id,offer_name,created_at&order=created_at.desc&limit=100`),
      dbGet('upi_events', `upi_id=eq.${e}&select=click_id,offer_name,event,amount,track_time&order=id.desc&limit=300`),
      dbGet('upi_payouts', `upi_id=eq.${e}&select=id,click_id,offer_name,event,amount,kind,status,utr,created_at,paid_at&order=id.desc&limit=300`),
      dbGet('referrals', `referrer_upi=eq.${e}&select=referred_upi,offer_name,status,created_at&order=id.desc&limit=200`),
      dbGet('upi_users', `upi_id=eq.${e}&select=code&limit=1`),
      dbGet('upi_subs', `upi_id=eq.${e}&select=id,offer_name,status,reject_reason,amount,created_at,reviewed_at&order=id.desc&limit=50`)
    ]);
    if (!Array.isArray(clicks)) return res.json({ ok: false, error: 'Tracker is not set up yet' });
    // user ko jo actually milna hai (refer split ke baad) = 'offer' payout ka amount; event ka full amount nahi
    const P0 = Array.isArray(pays) ? pays : [];
    const offPay = {};
    P0.forEach(p => { if (p.kind === 'offer' && p.status !== 'cancelled' && p.click_id) offPay[p.click_id + '|' + String(p.event).toLowerCase()] = Number(p.amount) || 0; });
    const byClick = {};
    (Array.isArray(conv) ? conv : []).forEach(c => {
      const k = c.click_id + '|' + String(c.event).toLowerCase();
      const amt = offPay[k] !== undefined ? offPay[k] : (Number(c.amount) || 0);
      (byClick[c.click_id] = byClick[c.click_id] || []).push({ event: c.event, amount: amt, track_time: c.track_time });
    });
    const clicksF = offQ ? clicks.filter(c => c.offer_name === offQ.name) : clicks;
    const items = clicksF.filter(c => inR(c.created_at) || (byClick[c.click_id] || []).some(v => inR(v.track_time))).map(c => {
      const msgOf = {}; try { const cf = offerCfgByName(c.offer_name) || {}; (Array.isArray(cf.events) ? cf.events : []).forEach(x => { if (x.message) msgOf[String(x.name).toLowerCase()] = x.message; }); } catch (_) {}
      const ev = (byClick[c.click_id] || []).slice().reverse().map(v => ({ ...v, message: msgOf[String(v.event).toLowerCase()] || '' }));
      const total = ev.reduce((a, b) => a + b.amount, 0);
      return { click_id: String(c.click_id).slice(-8), offer: c.offer_name, logo: logoOf(c.offer_name), click_time: c.created_at, events: ev, total: r2(total), status: ev.length ? 'tracked' : 'waiting' };
    });
    const P = offQ ? P0.filter(p => p.offer_name === offQ.name) : P0;
    const sum = f => r2(P.filter(f).reduce((a, b) => a + (Number(b.amount) || 0), 0));
    const code = (Array.isArray(me) && me[0]) ? me[0].code : (clicks.length ? await upiEnsureUser(upi) : null);
    const R0 = Array.isArray(refs) ? refs : [];
    const R = (offQ ? R0.filter(x => x.offer_name === offQ.name) : R0).filter(x => inR(x.created_at));
    res.json({
      ok: true, upi: maskUpi(upi), code,
      offer: offQ ? { name: offQ.name, cid: offQ.cid, logo: logoOf(offQ.name) } : null,
      totals: { earned: sum(p => p.status !== 'cancelled'), pending: sum(p => p.status !== 'paid' && p.status !== 'cancelled'), paid: sum(p => p.status === 'paid') },
      forms: (Array.isArray(subs) ? subs : []).map(x => ({ id: x.id, offer: x.offer_name, status: x.status, reason: x.reject_reason || '', amount: Number(x.amount) || 0, time: x.created_at, reviewed: x.reviewed_at })),
      items, payouts: P.map(p => ({ offer: p.offer_name, event: p.event, amount: Number(p.amount), kind: p.kind, status: p.status, utr: p.utr || '', time: p.created_at, paid_at: p.paid_at })),
      refer: { enabled: REFER_ENABLED, new_amt: REFER_NEW_AMT, ref_amt: REFER_REF_AMT, friends: R.length, rewarded: R.filter(x => x.status === 'rewarded').length, earned: r2(P.filter(p => p.kind === 'refer_ref' && p.status !== 'cancelled' && inR(p.created_at)).reduce((a, b) => a + (Number(b.amount) || 0), 0)), clicks: clicksF.filter(c => inR(c.created_at)).length, events: ((offQ && (offerCfgByName(offQ.name) || {}).events) || []).map(x => ({ id: x.name, label: x.message || x.name, count: (Array.isArray(conv) ? conv : []).filter(c => String(c.event).toLowerCase() === String(x.name).toLowerCase() && (!offQ || c.offer_name === offQ.name) && inR(c.track_time)).length })), list: R.slice(0, 50).map(x => ({ friend: maskUpi(x.referred_upi), offer: x.offer_name || '', status: x.status, time: x.created_at })) }
    });
  } catch (e) { console.error('UPI TRACK', e.message); res.json({ ok: false, error: 'Server error' }); }
});

app.get('/upi/refer-info', async (req, res) => {
  try {
    if (!rateLimit('upiri:' + reqIp(req), 60, 60000)) return res.status(429).json({ ok: false });
    const code = String(req.query.code || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12).toUpperCase();
    const qk = String(req.query.key || '').trim();
    let offer = getOfferByKey(qk);
    if (!offer && qk) { const lk = qk.toLowerCase(); offer = allOfferList().find(o => String(o.key).toLowerCase() === lk || String(o.cid || '').toLowerCase() === lk || String(o.name || '').toLowerCase() === lk) || null; }
    if (!offer) return res.json({ ok: true, found: false });
    if (!code) return res.json({ ok: true, found: true, valid: false });
    let ru = await dbGet('upi_users', `code=eq.${enc(code)}&select=upi_id,refer_new&limit=1`);
    if (!Array.isArray(ru)) ru = await dbGet('upi_users', `code=eq.${enc(code)}&select=upi_id&limit=1`);   // refer_new column not created yet
    if (!Array.isArray(ru) || !ru[0]) return res.json({ ok: true, found: true, valid: false });   // random/normal source code
    if (offerMode(offer.name) !== 'upi') return res.json({ ok: true, found: true, valid: false });   // wallet offer me UPI refer lagu nahi (page 404 nahi hoga)
    if (!REFER_ENABLED || !offFlag(offer.name, 'refer')) return res.json({ ok: true, found: true, blocked: true });
    const fx = offerReferFixed(offer.name);
    const tot = fx ? fx.tot : offerPayout(offer.name);
    let newAmt = fx ? fx.friend : defFriend(tot);
    const cn = ru[0].refer_new;
    if (REFER_CUSTOM && cn !== null && cn !== undefined && cn !== '' && Number(cn) >= 0) newAmt = r2(Math.min(tot, Number(cn)));
    res.json({ ok: true, found: true, valid: true, amount: newAmt });
  } catch (e) { res.json({ ok: true, found: true, valid: false }); }
});
app.post('/upi/refer', async (req, res) => {
  try {
    if (!rateLimit('upirf:' + reqIp(req), 20, 60000)) return res.status(429).json({ ok: false, error: 'Too many attempts, please wait a moment' });
    if (!REFER_ENABLED) return res.json({ ok: false, error: 'Refer & Earn is currently closed' });
    const b = req.body || {};
    const upi = String(b.upi || '').trim().toLowerCase();
    if (!UPI_RE.test(upi)) return res.json({ ok: false, error: 'Enter a valid UPI ID (name@bank)' });
    const cid = String(b.cid || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    const of = cid ? allOfferList().find(o => String(o.cid || '').toLowerCase() === cid.toLowerCase()) : allOfferList().find(o => o.link && offerMode(o.name) === 'upi');
    if (!of || offerMode(of.name) !== 'upi') return res.json({ ok: false, error: 'Offer not found' });
    if (!offFlag(of.name, 'refer')) return res.json({ ok: false, error: 'Refer & Earn is not available for this offer' });
    const fx = offerReferFixed(of.name);
    const tot = fx ? fx.tot : offerPayout(of.name), defNew = fx ? fx.friend : defFriend(tot);
    if (!(tot > 0)) return res.json({ ok: false, error: 'This offer has no payout to share' });
    const code = await upiEnsureUser(upi);
    const chk = await dbGet('upi_users', `upi_id=eq.${encodeURIComponent(upi)}&select=code&limit=1`);
    if (!Array.isArray(chk) || !chk[0]) return res.json({ ok: false, error: 'Could not create your refer link, please try again later' });
    let newAmt = defNew;
    if (REFER_CUSTOM && b.user_amount !== undefined && b.user_amount !== null && b.user_amount !== '') {
      const u = r2(parseFloat(b.user_amount));
      if (!(u >= 0) || u > tot) return res.json({ ok: false, error: 'User amount must be between 0 and ' + fmtAmt(tot) });
      newAmt = u;
      await dbPatch('upi_users', `upi_id=eq.${encodeURIComponent(upi)}`, { refer_new: u });
    } else if (REFER_CUSTOM) {
      const ru = await dbGet('upi_users', `upi_id=eq.${encodeURIComponent(upi)}&select=refer_new&limit=1`);
      if (Array.isArray(ru) && ru[0] && ru[0].refer_new !== null && ru[0].refer_new !== undefined) newAmt = Math.min(tot, Number(ru[0].refer_new));
    }
    const link = LANDING_BASE + of.cid + '?source=' + code;
    res.json({ ok: true, code, link, total: tot, new_amt: r2(newAmt), ref_amt: r2(tot - newAmt), custom: REFER_CUSTOM, share: referShare() });
  } catch (e) { console.error('UPI REFER', e.message); res.json({ ok: false, error: 'Server error' }); }
});

// ---- UPI forms: user UPI + screenshot bhejta hai, admin approve karta hai ----
const SHOT_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+$/;
const okShot = x => typeof x === 'string' && x.length < 1000000 && SHOT_RE.test(x);
const FIELD_TYPES = ['short', 'long', 'radio', 'select', 'upload', 'demo', 'info'];
function legacyFields(f) {
  const a = [];
  if (f.demo_shot) a.push({ id: 'demo', type: 'demo', label: 'Demo Screenshot', img: f.demo_shot });
  if (f.extra_label) a.push({ id: 'extra', type: 'short', label: f.extra_label, required: true });
  a.push({ id: 'shots', type: 'upload', label: 'Upload Your Screenshot', required: true, max: 4 });
  return a;
}
function cleanFields(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  return arr.slice(0, 25).map((x, i) => {
    const type = FIELD_TYPES.includes(x && x.type) ? x.type : null; if (!type) return null;
    let id = String((x && x.id) || 'q' + (i + 1)).replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'q' + (i + 1);
    while (seen.has(id)) id += 'x'; seen.add(id);
    const o = { id, type, label: String(x.label || '').trim().slice(0, 150), required: !!x.required };
    if (type === 'radio' || type === 'select') { o.options = (Array.isArray(x.options) ? x.options : []).map(v => String(v).trim().slice(0, 80)).filter(Boolean).slice(0, 12); if (o.options.length < 2) return null; }
    if (type === 'upload') o.max = Math.min(4, Math.max(1, parseInt(x.max) || 1));
    if (type === 'demo') { if (!okShot(x.img)) return null; o.img = x.img; }
    if (type === 'info') { o.text = String(x.text || '').trim().slice(0, 1500); if (!o.text) return null; }
    if (type !== 'demo' && type !== 'info' && !o.label) return null;
    return o;
  }).filter(Boolean);
}
const formFields = f => (Array.isArray(f.fields) && f.fields.length ? f.fields : legacyFields(f));
app.get('/upi/form', async (req, res) => {
  try {
    if (!rateLimit('upif:' + reqIp(req), 60, 60000)) return res.status(429).json({ ok: false });
    const id = parseInt(req.query.id);
    if (!(id > 0)) return res.json({ ok: false, error: 'Form not found' });
    const r = await dbGet('upi_forms', `id=eq.${id}&select=*&limit=1`);
    if (!Array.isArray(r) || !r[0] || r[0].active === false) return res.json({ ok: false, error: 'This form is closed or not found' });
    const f = r[0];
    if (f.expires_at && Date.now() > new Date(f.expires_at).getTime()) return res.json({ ok: false, error: 'This form is closed' });
    if (f.max_submissions > 0) {
      const cnt = await dbGet('upi_subs', `form_id=eq.${id}&status=neq.rejected&select=id`);
      if (Array.isArray(cnt) && cnt.length >= f.max_submissions) return res.json({ ok: false, error: 'This form has reached its submission limit' });
    }
    res.json({ ok: true, form: { id: f.id, title: f.title, offer_name: f.offer_name, description: f.instructions || '', amount: f.amount, fields: formFields(f), button_text: f.button_text || '', success_msg: f.success_msg || '' } });
  } catch (e) { res.json({ ok: false, error: 'Server error' }); }
});
async function tgSendShots(chat, shots, caption) {
  const base = `https://api.telegram.org/bot${BOT_TOKEN}/`;
  const blob = u => { const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(u); return m ? new Blob([Buffer.from(m[2], 'base64')], { type: m[1] }) : null; };
  const fd = new FormData(); fd.append('chat_id', String(chat));
  let method;
  if (shots.length === 1) { method = 'sendPhoto'; fd.append('photo', blob(shots[0]), 'shot.jpg'); fd.append('caption', caption); fd.append('parse_mode', 'HTML'); }
  else {
    method = 'sendMediaGroup';
    fd.append('media', JSON.stringify(shots.map((_, i) => Object.assign({ type: 'photo', media: 'attach://p' + i }, i === 0 ? { caption, parse_mode: 'HTML' } : {}))));
    shots.forEach((u, i) => fd.append('p' + i, blob(u), 'p' + i + '.jpg'));
  }
  const r = await fetch(base + method, { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
  return r.ok;
}
app.post('/upi/form/submit', async (req, res) => {
  try {
    if (!rateLimit('upifs:' + reqIp(req), 8, 60000)) return res.status(429).json({ ok: false, error: 'Too many attempts, please wait a moment' });
    const b = req.body || {};
    const id = parseInt(b.id), upi = String(b.upi || '').trim().toLowerCase();
    if (!UPI_RE.test(upi)) return res.json({ ok: false, error: 'Enter a valid UPI ID (name@bank)' });
    const f = await dbGet('upi_forms', `id=eq.${id}&select=*&limit=1`);
    if (!Array.isArray(f) || !f[0] || f[0].active === false) return res.json({ ok: false, error: 'This form is closed' });
    if (f[0].expires_at && Date.now() > new Date(f[0].expires_at).getTime()) return res.json({ ok: false, error: 'This form is closed' });
    if (f[0].max_submissions > 0) {
      const cnt = await dbGet('upi_subs', `form_id=eq.${id}&status=neq.rejected&select=id`);
      if (Array.isArray(cnt) && cnt.length >= f[0].max_submissions) return res.json({ ok: false, error: 'This form has reached its submission limit' });
    }
    const ip = reqIp(req);
    if (f[0].ip_limit > 0 && ip) {
      const ipc = await dbGet('upi_subs', `form_id=eq.${id}&ip=eq.${encodeURIComponent(ip)}&select=id`);
      if (Array.isArray(ipc) && ipc.length >= f[0].ip_limit) return res.json({ ok: false, error: 'Submission limit reached from this network' });
    }
    if (f[0].one_per_user !== false) {
      const already = await dbGet('upi_subs', `form_id=eq.${id}&upi_id=eq.${encodeURIComponent(upi)}&select=id&limit=1`);
      if (Array.isArray(already) && already.length > 0) return res.json({ ok: false, error: 'You have already submitted this form' });
    }
    const ans = b.answers && typeof b.answers === 'object' ? b.answers : {};
    const shots = [], parts = [];
    for (const fld of formFields(f[0])) {
      const v = ans[fld.id], need = fld.required, lab = fld.label || 'This field';
      if (fld.type === 'short' || fld.type === 'long') {
        const t = String(v == null ? '' : v).trim().slice(0, fld.type === 'long' ? 500 : 150);
        if (!t && need) return res.json({ ok: false, error: lab + ' is required' });
        if (t) parts.push(lab + ': ' + t);
      } else if (fld.type === 'radio' || fld.type === 'select') {
        const t = String(v == null ? '' : v);
        if (!t && need) return res.json({ ok: false, error: lab + ' is required' });
        if (t) { if (!(fld.options || []).includes(t)) return res.json({ ok: false, error: 'Invalid option for ' + lab }); parts.push(lab + ': ' + t); }
      } else if (fld.type === 'upload') {
        const arr = (Array.isArray(v) ? v : []).slice(0, fld.max || 1);
        if (!arr.length && need) return res.json({ ok: false, error: lab + ' is required' });
        if (!arr.every(okShot)) return res.json({ ok: false, error: 'Invalid screenshot (JPG/PNG)' });
        shots.push(...arr);
      }
    }
    if (shots.join('').length > 3500000 || shots.length > 8) return res.json({ ok: false, error: 'Screenshots are too large' });
    const extraTxt = parts.join(' | ').slice(0, 900);
    const open = await dbGet('upi_subs', `form_id=eq.${id}&upi_id=eq.${encodeURIComponent(upi)}&status=eq.pending&select=id`);
    if (Array.isArray(open) && open.length >= 2) return res.json({ ok: false, error: 'You already have 2 requests under review' });
    const row = { form_id: id, offer_name: f[0].offer_name || f[0].title, upi_id: upi, shot: shots.length ? JSON.stringify(shots) : null, extra: extraTxt, note: String(b.note || '').slice(0, 300), amount: f[0].amount || 0, status: 'pending', ip: reqIp(req) };
    if (!(await dbPostOk('upi_subs', row))) return res.json({ ok: false, error: 'Could not save, please try again' });
    await upiEnsureUser(upi);
    const cap = `<b>📸 New UPI form submission</b>\n\n<b>Form : ${escHtml(f[0].title)}</b>\n<b>UPI : ${escHtml(upi)}</b>\n<b>Amount : ₹${fmtAmt(f[0].amount || 0)}</b>` + (extraTxt ? `\n<b>${escHtml(extraTxt)}</b>` : '') + (b.note ? `\n<b>Note : ${escHtml(String(b.note).slice(0, 300))}</b>` : '') + `\n\n<b>Approve/Reject : Admin panel → Forms → Submissions</b>`;
    (async () => {
      let sent = false;
      if (f[0].tg_send === true && shots.length) { try { sent = await tgSendShots(ADMIN_ID, shots, cap.slice(0, 1000)); } catch (e) { console.error('FORM TG PHOTO', e.message); } }
      if (!sent) await sendMsg(ADMIN_ID, cap).catch(() => {});
    })();
    res.json({ ok: true });
  } catch (e) { console.error('UPI FORM SUBMIT', e.message); res.json({ ok: false, error: 'Server error' }); }
});
app.post('/upi/ensure', async (req, res) => {   // tracker page se code banane ke liye
  try {
    if (!rateLimit('upiens:' + reqIp(req), 10, 60000)) return res.status(429).json({ ok: false });
    const upi = String((req.body || {}).upi || '').trim().toLowerCase();
    if (!UPI_RE.test(upi)) return res.json({ ok: false });
    res.json({ ok: true, code: await upiEnsureUser(upi) });
  } catch (e) { res.json({ ok: false }); }
});

app.get('/postback', async (req, res) => {
  try {
    const { click_id = 'N/A', event = 'N/A', token } = req.query;

    if (token !== POSTBACK_TOKEN) {
      console.log('INVALID TOKEN:', token);
      return res.status(403).send('Forbidden');
    }

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (!rateLimit(ip, 50, 60000)) return res.status(429).send('Too Many Requests');

    console.log('POSTBACK RECEIVED:', req.query);
    res.send('OK'); // network ko turant ack (timeout/retry se double credit na ho)
    if (String(click_id).startsWith('upi')) { try { await upiPostback(click_id, event, req.query); } catch (e) { console.error('UPI POSTBACK ERROR', e); } return; }
    const phone = String(click_id).slice(0, 10); // click_id = phone + unique suffix

    let runTime = getTime();
    let offer = req.query.offer || 'Unknown';
    let clickEmail = '';

    try {
      let clicks = await dbGet('clicks', `click_id=eq.${encodeURIComponent(click_id)}&order=created_at.desc&limit=1`);
      if ((!Array.isArray(clicks) || clicks.length === 0) && !String(click_id).startsWith('upi')) {
        // exact click nahi mila (missing save / network ne id badli) -> same phone ka latest click
        clicks = await dbGet('clicks', `click_id=like.${encodeURIComponent(phone)}*&order=created_at.desc&limit=1`);
        console.log('POSTBACK FALLBACK LOOKUP:', click_id, Array.isArray(clicks) ? clicks.length : 'err');
      }
      if (Array.isArray(clicks) && clicks.length > 0) {
        offer = clicks[0].offer_name;
        clickEmail = clicks[0].email || '';
        runTime = new Date(clicks[0].created_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }).replace(',', '');
      }
    } catch(e) {}

    const config = offerCfgByName(offer) || (hiddenNames.has(offer) ? null : offerConfig[offer]) || {
      installAmt: 0, trialAmt: 0,
      installBalance: false, trialBalance: false,
      installComment: `${offer} Install`,
      trialComment: `${offer} Trial`
    };

    let amount = 0;
    let comment = '';
    let addBalance = false;
    const eventName = event?.trim().toLowerCase();

    const customEv = Array.isArray(config.events) ? config.events.find(e => String(e.name).toLowerCase() === eventName) : null;
    if (customEv) {
      amount = r2(parseFloat(customEv.amount) || 0);
      comment = customEv.message || `${offer} ${customEv.name}`;
      addBalance = customEv.balance !== false;
    } else if (['web', 'initial', 'install', 'e1', 'default'].includes(eventName)) {
      amount = config.installAmt || 0;
      comment = config.installComment;
      addBalance = config.installBalance;
    } else if (['trial', 'purchase', 'e2', 'gold_buy', 'signup', 'register', 'registration', 'deposit', 'af_subscribe'].includes(eventName)) {
      amount = config.trialAmt || 0;
      comment = config.trialComment;
      addBalance = config.trialBalance;
    } else {
      amount = r2(parseFloat(req.query.amount || 0));
      comment = `${offer} Complete`;
      addBalance = true;
    }

    // duplicate postback (network retry) ho to dobara credit mat karo
    try {
      const dup = await dbGet('conversions', `click_id=eq.${encodeURIComponent(click_id)}&event=eq.${encodeURIComponent(event)}&select=click_id&limit=1`);
      if (Array.isArray(dup) && dup.length > 0) { console.log('DUPLICATE POSTBACK IGNORED:', click_id, event); return; }
    } catch (e) {}

    await dbPost('conversions', { telegram_id: phone, click_id, offer_name: offer, amount, event });
    maybeTrackMail(offer, eventName, clickEmail, amount, click_id);
    // UPI reports me wallet events dikhen (identifier mobile@wallet)
    await dbPostOk('upi_events', { click_id, upi_id: phone + '@wallet', offer_name: offer, event, amount });

    const users = await dbGet('users', `phone=eq.${phone}`);
    const userPayment = users.length > 0 ? 'Success' : 'Failed';

    if (users.length > 0) {
      const u = users[0];
      if (addBalance && amount > 0) {
        const newBal = r2(parseFloat(u.balance) + amount);
        const newLife = r2(parseFloat(u.lifetime_earnings) + amount);
        await dbPatch('users', `phone=eq.${phone}`, { balance: newBal, lifetime_earnings: newLife });
        if (NOTIFY_USERS) await sendMsg(u.telegram_id, `<b>🧿 Cashback Credited 🧿</b>\n\n<b>💶 Amount  = ${fmtAmt(amount)}</b>\n<b>💰 Updated Balance = ${newBal.toFixed(2)}</b>\n\n<b>💡 Comment = ${comment}</b>`);
      } else if (amount > 0) {
        if (NOTIFY_USERS) await sendMsg(u.telegram_id, `<b>🧿 Cashback Credited 🧿</b>\n\n<b>💶 Amount  = ${fmtAmt(amount)}</b>\n<b>💰 Updated Balance = ${parseFloat(u.balance).toFixed(2)}</b>\n\n<b>💡 Comment = ${comment}</b>`);
      }
    }

    // Wallet credit ko UPI payout history me 'paid' row ke roop me dikhao (gateway pe kuch nahi jaata)
    if (users.length > 0 && addBalance && amount > 0) await dbPostOk('upi_payouts', { upi_id: phone + '@wallet', click_id, offer_name: offer, event, amount, kind: 'offer', status: 'paid', paid_at: new Date().toISOString() });

    const trackTime = getTime();
    const msg = `<b>Conversation Count 💝</b>\n\n<b>🎁 Offer Name - ${offer}</b>\n\n<b>User Id : ${maskPhone(phone)}</b>\n<b>User Amount : ₹${amount}</b>\n<b>🥳 User Payment : ${userPayment}</b>\n\n<b>Run Time - ${runTime}</b>\n<b>Track Time - ${trackTime}</b>\n\n<b>Powered By - CashFlix</b>`;
    if (TRACK_CHANNEL && offFlag(offer, 'track')) await sendMsg(CHAT_ID, msg);
  } catch(e) {
    console.error(e);
  }
  if (!res.headersSent) res.send('OK');
});

// ================= ADMIN PANEL (API + DB-backed offers + runtime settings) =================
const crypto = require('crypto');
// Admin panel sirf Telegram mini app se khulta hai. Naye bot ka token yaha (BotFather wala).
const ADMIN_BOT_TOKEN = process.env.ADMIN_BOT_TOKEN || '';
const ADMIN_TOKEN_KEY = crypto.createHash('sha256').update('cfadmin|' + ADMIN_BOT_TOKEN + (process.env.ADMIN_TEST_PASSWORD || '') + (process.env.ADMIN_OPEN || '') + '|' + (process.env.SUPABASE_KEY || '')).digest();

// Telegram WebApp initData verify: signature + fresh + user == ADMIN_ID
function verifyAdminInitData(initData) {
  try {
    if (!ADMIN_BOT_TOKEN || !initData) return false;
    const params = new URLSearchParams(String(initData));
    const hash = params.get('hash');
    if (!hash) return false;
    params.delete('hash');
    const dcs = [...params.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(ADMIN_BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
    const a = Buffer.from(calc), b = Buffer.from(hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    const authDate = parseInt(params.get('auth_date') || '0');
    if (!authDate || Date.now() / 1000 - authDate > 86400) return false;
    const user = JSON.parse(params.get('user') || '{}');
    return String(user.id) === String(ADMIN_ID);
  } catch (e) { return false; }
}

function adminMakeToken() {
  const exp = String(Date.now() + 12 * 3600 * 1000);
  return exp + '.' + crypto.createHmac('sha256', ADMIN_TOKEN_KEY).update(exp).digest('hex');
}
function adminCheckToken(tok) {
  if ((!ADMIN_BOT_TOKEN && !process.env.ADMIN_TEST_PASSWORD && process.env.ADMIN_OPEN !== 'true') || !tok) return false;
  const parts = String(tok).split('.');
  if (parts.length !== 2 || Number(parts[0]) < Date.now()) return false;
  const good = crypto.createHmac('sha256', ADMIN_TOKEN_KEY).update(parts[0]).digest('hex');
  const a = Buffer.from(parts[1]), b = Buffer.from(good);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function reqIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}
function adminRoute(method, path, handler) {
  app[method](path, async (req, res) => {
    try {
      if (!rateLimit('adm:' + reqIp(req), 240, 60000)) return res.status(429).json({ ok: false, error: 'Too many requests' });
      if (!isIpWhitelisted(reqIp(req))) return res.status(403).json({ ok: false, error: 'Is IP se admin panel allowed nahi hai' });
      if (!adminCheckToken(req.headers['x-admin-token'])) return res.status(401).json({ ok: false, error: 'Unauthorized' });
      const out = await handler(req, res);
      if (method === 'post') { try { auditLog(path, req.body || {}); } catch (e) {} }
      if (!res.headersSent) res.json(Object.assign({ ok: true }, out || {}));
    } catch (e) {
      console.error('ADMIN ERROR', path, e.message);
      if (!res.headersSent) res.status(400).json({ ok: false, error: e.message || 'Server error' });
    }
  });
}
const enc = encodeURIComponent;
const SB_HEADERS = () => ({ 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` });

async function dbCount(table, filter) {
  try {
    const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?select=*${filter ? '&' + filter : ''}`, {
      headers: Object.assign(SB_HEADERS(), { 'Prefer': 'count=exact', 'Range': '0-0' })
    });
    await res.text();
    const cr = res.headers.get('content-range');
    const n = cr ? parseInt(cr.split('/')[1]) : NaN;
    return isNaN(n) ? 0 : n;
  } catch (e) { return 0; }
}
async function dbSum(table, col, filter) {
  let total = 0;
  for (let page = 0; page < 100; page++) {
    const rows = await dbGet(table, `select=${col}${filter ? '&' + filter : ''}&limit=1000&offset=${page * 1000}`);
    if (!Array.isArray(rows)) break;
    rows.forEach(r => { total += parseFloat(r[col]) || 0; });
    if (rows.length < 1000) break;
  }
  return total;
}
async function dbUpsert(table, row, conflict) {
  try {
    const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflict}`, {
      method: 'POST',
      headers: Object.assign(SB_HEADERS(), { 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify(row)
    });
    if (!res.ok) { console.error('UPSERT FAILED', table, res.status, await res.text()); return false; }
    return true;
  } catch (e) { console.error('UPSERT ERROR', table, e.message); return false; }
}
async function dbDelete(table, filter) {
  try {
    const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, { method: 'DELETE', headers: SB_HEADERS() });
    return res.ok;
  } catch (e) { return false; }
}
function istTodayStartISO() {
  const d = new Date(Date.now() + 19800000);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - 19800000).toISOString();
}
function pickUser(u) {
  return {
    telegram_id: u.telegram_id, name: u.name, phone: u.phone,
    balance: parseFloat(u.balance) || 0, lifetime_earnings: parseFloat(u.lifetime_earnings) || 0,
    upi_id: u.upi_id || '', bank_account: u.bank_account || '', bank_ifsc: u.bank_ifsc || '',
    blocked: u.blocked === true
  };
}

// ---------- Runtime settings (DB table `settings`) ----------
let settingsTableOk = false;
function settingsSnapshot() {
  return { min_withdraw: MIN_WITHDRAW, withdraw_fee: WITHDRAW_FEE, cooldown_hours: WITHDRAW_COOLDOWN_HOURS, auto_payout_max: AUTO_PAYOUT_MAX, auto_payout_enabled: AUTO_PAYOUT_ENABLED, withdraw_enabled: WITHDRAW_ENABLED, maintenance: MAINTENANCE, track_channel: TRACK_CHANNEL, ip_check: IP_CHECK, captcha_global: CAPTCHA_GLOBAL, notify_users: NOTIFY_USERS, refer_enabled: REFER_ENABLED, refer_new_amt: REFER_NEW_AMT, refer_ref_amt: REFER_REF_AMT, refer_custom: REFER_CUSTOM, max_withdraw_day: MAX_WITHDRAW_DAY, gateway_url: GATEWAY_URL, gateway_active: GATEWAY_ACTIVE };
}
function applySettings(m) {
  const num = (v, d) => { const n = parseFloat(v); return isNaN(n) ? d : n; };
  if (m.min_withdraw !== undefined) MIN_WITHDRAW = Math.max(1, num(m.min_withdraw, MIN_WITHDRAW));
  if (m.withdraw_fee !== undefined) WITHDRAW_FEE = Math.max(0, num(m.withdraw_fee, WITHDRAW_FEE));
  if (m.cooldown_hours !== undefined) WITHDRAW_COOLDOWN_HOURS = Math.max(0, num(m.cooldown_hours, WITHDRAW_COOLDOWN_HOURS));
  if (m.auto_payout_max !== undefined) AUTO_PAYOUT_MAX = Math.max(0, num(m.auto_payout_max, AUTO_PAYOUT_MAX));
  if (m.auto_payout_enabled !== undefined) AUTO_PAYOUT_ENABLED = String(m.auto_payout_enabled) !== 'false';
  if (m.withdraw_enabled !== undefined) WITHDRAW_ENABLED = String(m.withdraw_enabled) !== 'false';
  if (m.maintenance !== undefined) MAINTENANCE = String(m.maintenance) === 'true';
  if (m.track_channel !== undefined) TRACK_CHANNEL = String(m.track_channel) !== 'false';
  if (m.ip_check !== undefined) IP_CHECK = String(m.ip_check) !== 'false';
  if (m.captcha_global !== undefined) CAPTCHA_GLOBAL = String(m.captcha_global) !== 'false';
  if (m.notify_users !== undefined) NOTIFY_USERS = String(m.notify_users) !== 'false';
  if (m.refer_enabled !== undefined) REFER_ENABLED = String(m.refer_enabled) !== 'false';
  if (m.refer_custom !== undefined) REFER_CUSTOM = String(m.refer_custom) !== 'false';
  if (m.refer_new_amt !== undefined) REFER_NEW_AMT = Math.max(0, num(m.refer_new_amt, REFER_NEW_AMT));
  if (m.refer_ref_amt !== undefined) REFER_REF_AMT = Math.max(0, num(m.refer_ref_amt, REFER_REF_AMT));
  if (m.max_withdraw_day !== undefined) MAX_WITHDRAW_DAY = Math.max(0, num(m.max_withdraw_day, MAX_WITHDRAW_DAY));
  if (m.gateway_url !== undefined) GATEWAY_URL = String(m.gateway_url || '').slice(0, 300);
  if (m.gateway_active !== undefined) GATEWAY_ACTIVE = String(m.gateway_active) !== 'false';
}
// ---------- EarnMudra-panel new real features: IP whitelist, UPI ban list, admin roster ----------
async function loadExtraSettings() {
  try {
    const rows = await dbGet('settings', `k=in.(ip_whitelist,upi_banned,admin_list,gateway_secret)&select=k,v`);
    if (Array.isArray(rows)) rows.forEach(r => {
      try {
        if (r.k === 'ip_whitelist') IP_WHITELIST = JSON.parse(r.v) || [];
        if (r.k === 'upi_banned') UPI_BANNED = JSON.parse(r.v) || [];
        if (r.k === 'admin_list') ADMIN_LIST = JSON.parse(r.v) || [];
        if (r.k === 'gateway_secret') GATEWAY_SECRET = r.v || '';
      } catch (e) {}
    });
  } catch (e) {}
}
function isIpWhitelisted(ip) {
  if (!IP_WHITELIST.length) return true; // empty list = no restriction
  return IP_WHITELIST.indexOf(ip) >= 0;
}
function isUpiBanned(upi_id) {
  return UPI_BANNED.indexOf(String(upi_id || '').toLowerCase()) >= 0;
}
async function loadSettings() {
  try {
    const rows = await dbGet('settings', 'select=k,v');
    if (!Array.isArray(rows)) { settingsTableOk = false; return; }
    settingsTableOk = true;
    const m = {};
    rows.forEach(r => { m[r.k] = r.v; });
    applySettings(m);
    try { if (!adminLog.length && m.admin_log) adminLog = JSON.parse(m.admin_log) || []; } catch (e) {}
    try { offerFlags = JSON.parse(m.offer_flags || '{}') || {}; } catch (e) {}
    syncOfferFlags();
    try { const hid = JSON.parse(m.hidden_offers || '{}'); hiddenKeys = new Set(hid.keys || []); hiddenNames = new Set(hid.names || []); } catch (e) {}
  } catch (e) {}
}

// ---------- Hidden (deleted) offers that live in this file ----------
let hiddenKeys = new Set();
let hiddenNames = new Set();
async function saveHidden() {
  return dbUpsert('settings', { k: 'hidden_offers', v: JSON.stringify({ keys: [...hiddenKeys], names: [...hiddenNames] }) }, 'k');
}

// ---------- DB-backed offers (merged with offers hard-coded in this file) ----------
let offersTableOk = false;
let dbOffers = {};   // key -> offer
function cfgFromRow(r) {
  return {
    installAmt: parseFloat(r.install_amt) || 0, trialAmt: parseFloat(r.trial_amt) || 0,
    installBalance: r.install_balance === true, trialBalance: r.trial_balance !== false,
    installComment: r.install_comment || `${r.name} Install`, trialComment: r.trial_comment || `${r.name} Trial`,
    events: Array.isArray(r.events) ? r.events.map(e => ({ name: String(e.name || ''), amount: parseFloat(e.amount) || 0, balance: e.balance !== false, auto: e.auto === true, message: String(e.message || '') })) : []
  };
}
async function loadOffers() {
  try {
    const rows = await dbGet('offers', 'select=*');
    if (!Array.isArray(rows)) { offersTableOk = false; return; }
    offersTableOk = true;
    const m = {};
    rows.forEach(r => { m[r.key] = { key: r.key, name: r.name, cid: r.cid, link: r.link || '', param: r.param || 'p1', cfg: cfgFromRow(r), source: 'db' }; });
    dbOffers = m;
  } catch (e) {}
}
function allOffersMap() {
  const out = {};
  const cidByKey = {};
  Object.keys(CID_MAP).forEach(c => { cidByKey[CID_MAP[c]] = c; });
  Object.keys(OFFERS).forEach(k => {
    if (hiddenKeys.has(k)) return;
    const o = OFFERS[k];
    out[k] = { key: k, name: o.name, cid: cidByKey[k] || '', link: o.link || '', param: o.param || 'p1', cfg: offerConfig[o.name] || { installAmt: 0, trialAmt: 0, installBalance: false, trialBalance: true, installComment: `${o.name} Install`, trialComment: `${o.name} Trial` }, source: 'code' };
  });
  Object.keys(dbOffers).forEach(k => { out[k] = dbOffers[k]; });
  return out;
}
function allOfferList() { return Object.values(allOffersMap()); }
function getOfferByKey(key) { return allOffersMap()[key] || null; }
function cidToKey(cid) {
  const hit = allOfferList().find(o => o.cid && o.cid === cid);
  return hit ? hit.key : null;
}
function offerCfgByName(name) {
  const hit = allOfferList().find(o => o.name === name);
  return hit ? hit.cfg : null;
}

// ---------- Auth ----------
app.post('/admin/login', (req, res) => {
  if (!rateLimit('admlogin:' + reqIp(req), 15, 60000)) return res.status(429).json({ ok: false, error: 'Bahut attempts. 1 minute baad try karo.' });
  // SIRF TEST KE LIYE: Render me ADMIN_TEST_PASSWORD set ho tabhi Chrome se password login chalta hai. Test ke baad env hata do.
  // SIRF TEST: ADMIN_OPEN=true ho to bina login ke panel khulta hai (khatarnak, test ke turant baad hata do)
  if (process.env.ADMIN_OPEN === 'true' && req.body && req.body.open === true) return res.json({ ok: true, token: adminMakeToken() });
  // ADMIN_PASSWORD: admin ka permanent password (Render env me set karein). ADMIN_TEST_PASSWORD sirf purana test fallback hai.
  const testPw = process.env.ADMIN_PASSWORD || process.env.ADMIN_TEST_PASSWORD || '';
  const givenPw = req.body && req.body.password;
  if (testPw && givenPw) {
    if (!safeEq(givenPw, testPw)) return res.status(401).json({ ok: false, error: 'Wrong password' });
    return res.json({ ok: true, token: adminMakeToken() });
  }
  if (!ADMIN_BOT_TOKEN) return res.status(503).json({ ok: false, error: 'ADMIN_BOT_TOKEN Render env me set nahi hai' });
  if (!verifyAdminInitData(req.body && req.body.initData)) return res.status(401).json({ ok: false, error: 'Sirf admin apne Telegram bot se khol sakta hai' });
  res.json({ ok: true, token: adminMakeToken() });
});

// ---------- Dashboard ----------
adminRoute('get', '/admin/stats', async () => {
  const today = enc(istTodayStartISO());
  const [users, blocked, pend, proc, paid, canc, clicks, clicksToday, conv, usersBal, paidAmt, pendAmt, procAmt] = await Promise.all([
    dbCount('users'), dbCount('users', 'blocked=eq.true'),
    dbCount('withdrawals', 'status=eq.pending'), dbCount('withdrawals', 'status=eq.processing'),
    dbCount('withdrawals', 'status=eq.paid'), dbCount('withdrawals', 'status=eq.cancelled'),
    dbCount('clicks'), dbCount('clicks', `created_at=gte.${today}`), dbCount('conversions'),
    dbSum('users', 'balance'), dbSum('withdrawals', 'amount', 'status=eq.paid'),
    dbSum('withdrawals', 'amount', 'status=eq.pending'), dbSum('withdrawals', 'amount', 'status=eq.processing')
  ]);
  return { stats: { users, blocked, pending: pend, processing: proc, paid, cancelled: canc, clicks, clicks_today: clicksToday, conversions: conv, wallet_balance: usersBal, paid_amount: paidAmt, pending_amount: pendAmt, processing_amount: procAmt } };
});

adminRoute('get', '/admin/health', async () => {
  const colOk = async (table, filter) => Array.isArray(await dbGet(table, filter));
  const checks = [
    { k: 'Bot token', ok: !!BOT_TOKEN, hint: 'Render env: BOT_TOKEN' },
    { k: 'Admin bot token', ok: !!ADMIN_BOT_TOKEN, hint: 'Render env: ADMIN_BOT_TOKEN (naye admin bot ka token)' },
    { k: 'Supabase connection', ok: await colOk('users', 'select=telegram_id&limit=1'), hint: 'SUPABASE_URL / SUPABASE_KEY' },
    { k: 'Postback token strong', ok: POSTBACK_TOKEN !== 'cash', hint: 'POSTBACK_TOKEN abhi default "cash" hai, strong token set karo' },
    { k: 'Gateway keys', ok: !!(GW_ID && GW_SECRET), hint: 'GATEWAY_CLIENT_ID / GATEWAY_CLIENT_SECRET' },
    { k: 'Turnstile secret', ok: !!TURNSTILE_SECRET, hint: 'TURNSTILE_SECRET' },
    { k: 'withdrawals.order_id / utr columns', ok: await colOk('withdrawals', 'select=order_id,utr&limit=1'), hint: 'SQL: ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS order_id TEXT, ADD COLUMN IF NOT EXISTS utr TEXT;' },
    { k: 'clicks.ip column', ok: await colOk('clicks', 'select=ip&limit=1'), hint: 'SQL: ALTER TABLE clicks ADD COLUMN IF NOT EXISTS ip TEXT;' },
    { k: 'offer_status.captcha column', ok: await colOk('offer_status', 'select=captcha&limit=1'), hint: 'SQL: ALTER TABLE offer_status ADD COLUMN IF NOT EXISTS captcha BOOLEAN DEFAULT true;' },
    { k: 'users.blocked column', ok: await colOk('users', 'select=blocked&limit=1'), hint: 'SQL: ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked BOOLEAN DEFAULT false;' },
    { k: 'UPI + Refer tables', ok: await colOk('upi_payouts', 'select=id&limit=1') && await colOk('upi_clicks', 'select=click_id&limit=1') && await colOk('referrals', 'select=id&limit=1') && await colOk('upi_users', 'select=code&limit=1') && await colOk('upi_events', 'select=id&limit=1') && await colOk('upi_forms', 'select=id&limit=1') && await colOk('upi_subs', 'select=id&limit=1'), hint: 'Setup SQL (Settings tab) chalao' },
    { k: 'offers table (panel se offers)', ok: offersTableOk, hint: 'Setup SQL (Settings tab) chalao' },
    { k: 'offers.events column', ok: await colOk('offers', 'select=events&limit=1'), hint: 'SQL: ALTER TABLE offers ADD COLUMN IF NOT EXISTS events JSONB DEFAULT \'[]\'::jsonb;' },
    { k: 'settings table (panel se settings)', ok: settingsTableOk, hint: 'Setup SQL (Settings tab) chalao' }
  ];
  return { checks };
});

// ---------- Withdrawals ----------
async function attachUsers(rows) {
  const ids = [...new Set(rows.map(r => String(r.telegram_id)).filter(x => /^\d+$/.test(x)))];
  const map = {};
  if (ids.length) {
    const users = await dbGet('users', `telegram_id=in.(${ids.join(',')})&select=*`);
    if (Array.isArray(users)) users.forEach(u => { map[String(u.telegram_id)] = pickUser(u); });
  }
  return map;
}
adminRoute('get', '/admin/withdrawals', async (req) => {
  const status = String(req.query.status || 'pending');
  const off = Math.max(0, parseInt(req.query.offset) || 0);
  let f = `order=created_at.desc&limit=50&offset=${off}`;
  if (['pending', 'processing', 'paid', 'cancelled'].includes(status)) f += `&status=eq.${status}`;
  const rows = await dbGet('withdrawals', f);
  if (!Array.isArray(rows)) throw new Error('Withdrawals load nahi hue');
  const umap = await attachUsers(rows);
  let counts = null;
  if (off === 0) { const c = await Promise.all([dbCount('withdrawals'), dbCount('withdrawals', 'status=eq.pending'), dbCount('withdrawals', 'status=eq.processing'), dbCount('withdrawals', 'status=eq.paid'), dbCount('withdrawals', 'status=eq.cancelled')]); counts = { all: c[0], pending: c[1], processing: c[2], paid: c[3], cancelled: c[4] }; }
  return { counts, has_more: rows.length === 50, withdrawals: rows.map(w => ({
    request_id: w.request_id, telegram_id: w.telegram_id, amount: parseFloat(w.amount) || 0, payment: w.upi_id || '',
    status: w.status, created_at: w.created_at, utr: w.utr || '', order_id: w.order_id || '', user: umap[String(w.telegram_id)] || null
  })) };
});
const REQ_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
adminRoute('post', '/admin/withdrawal/approve', async (req) => {
  const id = String((req.body || {}).request_id || '');
  if (!REQ_ID_RE.test(id)) throw new Error('Invalid request id');
  const rows = await dbPatchReturn('withdrawals', `request_id=eq.${enc(id)}&status=eq.pending`, { status: 'paid' });
  if (!rows.length) throw new Error('Already processed ya request nahi mili');
  const w = rows[0];
  await sendMsg(w.telegram_id, `<b>Your withdrawal request of ₹${parseFloat(w.amount).toFixed(2)} has been approved! ✅</b>`);
  return { message: 'Marked paid, user ko message gaya' };
});
adminRoute('post', '/admin/withdrawal/cancel', async (req) => {
  const id = String((req.body || {}).request_id || '');
  if (!REQ_ID_RE.test(id)) throw new Error('Invalid request id');
  const rows = await dbPatchReturn('withdrawals', `request_id=eq.${enc(id)}&status=in.(pending,failed)`, { status: 'cancelled' });
  if (!rows.length) throw new Error('Already processed ya request nahi mili');
  const w = rows[0];
  const users = await dbGet('users', `telegram_id=eq.${w.telegram_id}`);
  if (Array.isArray(users) && users.length > 0) {
    await dbPatch('users', `telegram_id=eq.${w.telegram_id}`, { balance: r2(parseFloat(users[0].balance) + parseFloat(w.amount)) });
  }
  await sendMsg(w.telegram_id, `<b>❌ Your withdraw request failed. Please contact CashFlix support.</b>\n\n<b>💰 ₹${parseFloat(w.amount).toFixed(2)} has been refunded to your wallet!</b>`);
  return { message: 'Cancelled, amount refund ho gaya' };
});
adminRoute('post', '/admin/withdrawal/gateway', async (req) => {
  const id = String((req.body || {}).request_id || '');
  if (!REQ_ID_RE.test(id)) throw new Error('Invalid request id');
  const rows = await dbGet('withdrawals', `request_id=eq.${enc(id)}&status=eq.pending&limit=1`);
  if (!Array.isArray(rows) || !rows.length) throw new Error('Pending request nahi mili');
  const w = rows[0];
  const started = await startAutoPayout({ request_id: w.request_id, telegram_id: w.telegram_id, amount: parseFloat(w.amount), upi_id: w.upi_id, retry: true }, true);
  if (!started) throw new Error('Gateway se nahi ho sakta (sirf UPI, aur gateway keys set honi chahiye)');
  return { message: 'Gateway payout shuru ho gaya' };
});

// ---------- Users ----------
adminRoute('get', '/admin/users', async (req) => {
  const q = String(req.query.q || '').trim().slice(0, 40);
  const off = Math.max(0, parseInt(req.query.offset) || 0);
  const sort = { balance: 'balance.desc', earnings: 'lifetime_earnings.desc', name: 'name.asc' }[String(req.query.sort || 'balance')] || 'balance.desc';
  let f = `select=*&limit=50&offset=${off}`;
  if (!q) f += `&order=${sort}`;
  else if (/^\d+$/.test(q)) f += `&or=(phone.eq.${q},telegram_id.eq.${q},phone.like.*${q}*)`;
  else f += `&name=ilike.*${enc(q.replace(/[^\w .@-]/g, ''))}*`;
  const rows = await dbGet('users', f);
  if (!Array.isArray(rows)) throw new Error('Users load nahi hue');
  const total = q ? rows.length : await dbCount('users');
  return { users: rows.map(pickUser), total, has_more: rows.length === 50 };
});
adminRoute('get', '/admin/user', async (req) => {
  const tid = String(req.query.telegram_id || '');
  if (!/^\d+$/.test(tid)) throw new Error('Invalid telegram id');
  const users = await dbGet('users', `telegram_id=eq.${tid}&select=*`);
  if (!Array.isArray(users) || !users.length) throw new Error('User nahi mila');
  const u = pickUser(users[0]);
  const [wd, conv, clk] = await Promise.all([
    dbGet('withdrawals', `telegram_id=eq.${tid}&order=created_at.desc&limit=20`),
    dbGet('conversions', `telegram_id=eq.${enc(u.phone || 'x')}&order=id.desc&limit=20`),
    dbGet('clicks', `click_id=like.${enc((u.phone || 'x') + '*')}&order=created_at.desc&limit=20&select=*`)
  ]);
  return { user: u, withdrawals: Array.isArray(wd) ? wd.map(w => ({ request_id: w.request_id, amount: parseFloat(w.amount) || 0, status: w.status, payment: w.upi_id, created_at: w.created_at })) : [],
    conversions: Array.isArray(conv) ? conv.map(c => ({ offer_name: c.offer_name, amount: c.amount, event: c.event, track_time: c.track_time })) : [],
    clicks: Array.isArray(clk) ? clk.map(c => ({ click_id: c.click_id, offer_name: c.offer_name, created_at: c.created_at, ip: c.ip || '' })) : [] };
});
adminRoute('post', '/admin/user/balance', async (req) => {
  const b = req.body || {};
  const tid = String(b.telegram_id || '');
  const amount = r2(parseFloat(b.amount));
  if (!/^\d+$/.test(tid) || isNaN(amount) || amount === 0 || Math.abs(amount) > 100000) throw new Error('Invalid telegram id ya amount');
  const users = await dbGet('users', `telegram_id=eq.${tid}`);
  if (!Array.isArray(users) || !users.length) throw new Error('User nahi mila');
  const u = users[0];
  const newBal = r2(Math.max(0, parseFloat(u.balance) + amount));
  const rows = await dbPatchReturn('users', `telegram_id=eq.${tid}`, { balance: newBal });
  if (!rows.length) throw new Error('Balance update fail');
  if (amount > 0) { try { await dbPatch('users', `telegram_id=eq.${tid}`, { lifetime_earnings: r2((parseFloat(u.lifetime_earnings) || 0) + amount) }); } catch (e) {} }
  const reason = sanitize(b.reason || '').slice(0, 80);
  await sendMsg(ADMIN_ID, `<b>🛠 Admin panel: balance ${amount > 0 ? '+' : ''}${amount} → ${u.name || tid} (${u.phone || ''})</b>\n<b>New balance: ₹${newBal.toFixed(2)}</b>${reason ? `\n<b>Reason: ${reason}</b>` : ''}`);
  if (b.notify) await sendMsg(tid, `<b>💰 Your wallet balance has been updated.</b>\n\n<b>Updated Balance = ${newBal.toFixed(2)}</b>`);
  return { balance: newBal, message: `Balance ab ₹${newBal.toFixed(2)}` };
});
adminRoute('post', '/admin/user/block', async (req) => {
  const b = req.body || {};
  const tid = String(b.telegram_id || '');
  if (!/^\d+$/.test(tid)) throw new Error('Invalid telegram id');
  const rows = await dbPatchReturn('users', `telegram_id=eq.${tid}`, { blocked: b.blocked === true });
  if (!rows.length) throw new Error('Save nahi hua. Supabase me chalao: ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked BOOLEAN DEFAULT false;');
  return { message: b.blocked === true ? 'User blocked' : 'User unblocked' };
});

// ---------- Ban Control (UPI side — upi_users table has no blocked column, so a real settings-backed ban list is enforced in /go) ----------
adminRoute('get', '/admin/upi/banlist', async () => ({ banned: UPI_BANNED.slice() }));
adminRoute('post', '/admin/upi/ban', async (req) => {
  const b = req.body || {};
  const upi = String(b.upi_id || '').trim().toLowerCase();
  if (!UPI_RE.test(upi)) throw new Error('Invalid UPI id');
  const blocked = b.blocked === true;
  UPI_BANNED = UPI_BANNED.filter(x => x !== upi);
  if (blocked) UPI_BANNED.push(upi);
  const ok = await dbUpsert('settings', { k: 'upi_banned', v: JSON.stringify(UPI_BANNED) }, 'k');
  return { message: blocked ? (upi + ' ban ho gaya — ab yeh click/earn nahi kar sakta') : (upi + ' unban ho gaya'), persisted: !!ok, banned: UPI_BANNED.slice() };
});

// ---------- IP Whitelist (real enforcement — see isIpWhitelisted() used inside adminRoute) ----------
adminRoute('get', '/admin/ip-whitelist', async (req) => ({ ips: IP_WHITELIST.slice(), your_ip: reqIp(req) }));
adminRoute('post', '/admin/ip-whitelist/save', async (req) => {
  const list = Array.isArray((req.body || {}).ips) ? (req.body || {}).ips : [];
  const clean = list.map(x => String(x || '').trim()).filter(x => /^[0-9a-fA-F:.]{3,45}$/.test(x)).slice(0, 50);
  const myIp = reqIp(req);
  if (clean.length && clean.indexOf(myIp) === -1) throw new Error('Apni khud ki IP (' + myIp + ') list me rakho, nahi toh khud lock ho jaoge');
  IP_WHITELIST = clean;
  const ok = await dbUpsert('settings', { k: 'ip_whitelist', v: JSON.stringify(IP_WHITELIST) }, 'k');
  return { message: clean.length ? 'IP whitelist on — sirf yeh IPs admin panel khol sakengi' : 'IP whitelist khaali — sab IPs allowed', persisted: !!ok, ips: IP_WHITELIST.slice() };
});

// ---------- Admins roster (display/record only — login sirf ADMIN_ID ke Telegram se hota hai, yeh list auth nahi badalti) ----------
adminRoute('get', '/admin/admins', async () => ({ admins: ADMIN_LIST.slice(), super_admin: ADMIN_ID }));
adminRoute('post', '/admin/admin/save', async (req) => {
  const b = req.body || {};
  const id = String(b.id || '').trim();
  if (!/^\d{4,15}$/.test(id)) throw new Error('Telegram ID numeric honi chahiye');
  if (id === ADMIN_ID) throw new Error('Yeh super admin hai, isko roster me alag se edit nahi kar sakte');
  const entry = { id, label: String(b.label || '').slice(0, 60), role: String(b.role || 'viewer').slice(0, 20), active: b.active !== false };
  ADMIN_LIST = ADMIN_LIST.filter(a => a.id !== id);
  ADMIN_LIST.push(entry);
  const ok = await dbUpsert('settings', { k: 'admin_list', v: JSON.stringify(ADMIN_LIST) }, 'k');
  return { message: 'Save ho gaya (note: yeh sirf record hai, panel login abhi bhi sirf super-admin ke Telegram se hota hai)', persisted: !!ok, admins: ADMIN_LIST.slice() };
});
adminRoute('post', '/admin/admin/delete', async (req) => {
  const id = String((req.body || {}).id || '').trim();
  if (id === ADMIN_ID) throw new Error('Super admin delete nahi ho sakta');
  ADMIN_LIST = ADMIN_LIST.filter(a => a.id !== id);
  const ok = await dbUpsert('settings', { k: 'admin_list', v: JSON.stringify(ADMIN_LIST) }, 'k');
  return { message: 'Hata diya', persisted: !!ok, admins: ADMIN_LIST.slice() };
});

// ---------- Gateway settings (url/active via settingsSnapshot; secret kept server-side only, never sent to frontend) ----------
adminRoute('get', '/admin/gateway', async () => ({ gateway_url: GATEWAY_URL, gateway_active: GATEWAY_ACTIVE, gateway_secret_set: !!GATEWAY_SECRET }));
adminRoute('post', '/admin/gateway/save', async (req) => {
  const b = req.body || {};
  if (b.gateway_url !== undefined) GATEWAY_URL = String(b.gateway_url || '').slice(0, 300);
  if (b.gateway_active !== undefined) GATEWAY_ACTIVE = b.gateway_active !== false;
  const ok1 = await dbUpsert('settings', { k: 'gateway_url', v: GATEWAY_URL }, 'k');
  const ok2 = await dbUpsert('settings', { k: 'gateway_active', v: String(GATEWAY_ACTIVE) }, 'k');
  let ok3 = true;
  if (b.gateway_secret) { GATEWAY_SECRET = String(b.gateway_secret).slice(0, 300); ok3 = await dbUpsert('settings', { k: 'gateway_secret', v: GATEWAY_SECRET }, 'k'); }
  return { message: 'Gateway settings save ho gayi', persisted: !!(ok1 && ok2 && ok3), gateway_url: GATEWAY_URL, gateway_active: GATEWAY_ACTIVE, gateway_secret_set: !!GATEWAY_SECRET };
});

// ---------- Offers ----------
adminRoute('get', '/admin/offers', async () => {
  const st = await dbGet('offer_status', 'select=*');
  const stMap = {};
  if (Array.isArray(st)) st.forEach(r => { stMap[r.offer_name] = { is_active: r.is_active !== false, captcha: r.captcha !== false }; });
  const list = allOfferList().map(o => Object.assign({}, o, { status: stMap[o.name] || { is_active: true, captcha: true } }));
  const known = new Set(list.map(o => o.name));
  const legacy = Object.keys(offerConfig).filter(n => !known.has(n) && !hiddenNames.has(n)).map(n => ({ name: n, cfg: offerConfig[n], status: stMap[n] || { is_active: true, captcha: true } }));
  return { offers: list, legacy, offers_table_ok: offersTableOk, flags: offerFlags };
});
adminRoute('post', '/admin/offer/save', async (req) => {
  const b = req.body || {};
  const key = String(b.key || '').trim(), name = String(b.name || '').trim(), cid = String(b.cid || '').trim();
  const link = String(b.link || '').trim(), param = String(b.param || 'p1').trim();
  if (!/^[A-Za-z0-9]{1,10}$/.test(key)) throw new Error('Key: 1-10 letters/numbers');
  if (!/^[A-Za-z0-9 ._&+()-]{1,40}$/.test(name)) throw new Error('Name: letters, numbers, space . _ & + - ( ) (max 40)');
  if (!/^[A-Za-z0-9]{2,30}$/.test(cid)) throw new Error('CID: 2-30 letters/numbers');
  if (!/^[A-Za-z0-9_]{1,30}$/.test(param)) throw new Error('Param naam galat');
  if (link && !/^https:\/\/[^\s<>"']+$/.test(link)) throw new Error('Link https:// se shuru hona chahiye');
  const clash = allOfferList().find(o => o.key !== key && (o.cid === cid || o.name === name));
  if (clash) throw new Error(`CID ya naam "${clash.name}" me pehle se use ho raha hai`);
  const n = (v, d) => { const x = parseFloat(v); return isNaN(x) || x < 0 ? d : x; };
  const events = [];
  const seenEv = new Set();
  const evIn = Array.isArray(b.events) ? b.events : [];
  if (evIn.length > 20) throw new Error('Maximum 20 events');
  for (const e of evIn) {
    const en = String((e && e.name) || '').trim();
    if (!en) continue;
    if (!/^[A-Za-z0-9_ .-]{1,40}$/.test(en)) throw new Error(`Event name galat: "${en}" (letters, numbers, space . _ - )`);
    const amt = parseFloat(e.amount);
    if (isNaN(amt) || amt < 0 || amt > 100000) throw new Error(`Event "${en}" ka amount galat hai`);
    if (seenEv.has(en.toLowerCase())) throw new Error(`Event "${en}" do baar likha hai`);
    seenEv.add(en.toLowerCase());
    events.push({ name: en, amount: r2(amt), balance: e.balance !== false, auto: e.auto === true, message: sanitize(e.message || '').slice(0, 60) });
  }
  const row = {
    key, name, cid, link, param,
    // install/trial amount aur comments: jo pehle se hain wahi rakho (save se 0 na ho jaye)
    ...(function () {
      const prev = (dbOffers[key] && dbOffers[key].cfg) || offerConfig[name] || null;
      if (!prev) return { install_amt: 0, trial_amt: 0, install_balance: false, trial_balance: true, install_comment: `${name} Install`, trial_comment: `${name} Trial` };
      return {
        install_amt: r2(prev.installAmt || 0), trial_amt: r2(prev.trialAmt || 0),
        install_balance: prev.installBalance === true, trial_balance: prev.trialBalance !== false,
        install_comment: prev.installComment || `${name} Install`, trial_comment: prev.trialComment || `${name} Trial`
      };
    })(),
    events
  };
  if (!(await dbUpsert('offers', row, 'key'))) throw new Error('Save nahi hua. Settings tab ka Setup SQL chalaya? (offers.events column bhi chahiye)');
  const ex = await dbGet('offer_status', `offer_name=eq.${enc(name)}`);
  if (Array.isArray(ex) && ex.length === 0) await dbPost('offer_status', { offer_name: name, is_active: true });
  // Payment method: extra.paymentOptions = WALLET ho to wallet (UPI wala page hamesha mode 'upi' bhejta hai), warna b.mode
  const poIn = String((b.extra && b.extra.paymentOptions) || '').toUpperCase();
  const resolvedMode = poIn === 'WALLET' ? 'wallet' : ((b.mode === 'upi' || b.mode === 'wallet') ? b.mode : null);
  if (resolvedMode) {
    offerFlags[name] = Object.assign({}, offerFlags[name], { mode: resolvedMode });
    if (b.refer !== undefined) offerFlags[name].refer = String(b.refer) !== 'false';
    if (b.content && typeof b.content === 'object') {
      const prevC = ((offerFlags[name] || {}).extra || {}).content || {};
      const C = Object.assign({}, prevC);
      if (b.content.cbTerms !== undefined) C.cbTerms = String(b.content.cbTerms || '').slice(0, 2000);
      if (b.content.confirmValue !== undefined) { const cv = parseFloat(b.content.confirmValue); C.confirmValue = cv >= 0 && cv <= 9999 ? cv : CONTENT_DEFAULT.confirmValue; }
      if (b.content.confirmUnit !== undefined) C.confirmUnit = cUnit(b.content.confirmUnit);
      delete C.importantInfo;
      offerFlags[name] = Object.assign({}, offerFlags[name]);
      offerFlags[name].extra = Object.assign({}, offerFlags[name].extra, { content: C });
    }
    if (b.landing && typeof b.landing === 'object') {
      const L = {}; ['title', 'amount', 'logo', 'sub', 'cb', 'btn', 'lab', 'ph', 's1', 's2', 's3', 'pw'].forEach(k => { if (b.landing[k] !== undefined) L[k] = String(b.landing[k]).slice(0, 300); });
      offerFlags[name].landing = L;
    }
    if (b.extra && typeof b.extra === 'object') { const prevX = offerFlags[name].extra || {}; offerFlags[name].extra = Object.assign(sanitizeOfferExtra(b.extra), { trackMail: prevX.trackMail === true, trackMailEvents: prevX.trackMailEvents, collectMail: prevX.collectMail, showTracker: prevX.showTracker, content: prevX.content }); }
    // mode aur paymentOptions hamesha sync
    const curPo = String((offerFlags[name].extra || {}).paymentOptions || '').toUpperCase();
    const po = resolvedMode === 'wallet' ? 'WALLET' : (curPo === 'BANK' ? 'BANK' : 'UPI');
    offerFlags[name].extra = Object.assign({}, offerFlags[name].extra, { paymentOptions: po });
    await dbUpsert('settings', { k: 'offer_flags', v: JSON.stringify(offerFlags) }, 'k');
  }
  await loadOffers();
  return { message: 'Offer save ho gaya' };
});
adminRoute('post', '/admin/offer/delete', async (req) => {
  const b = req.body || {};
  const key = String(b.key || ''), legacyName = String(b.name || '');
  // purane (payout-only) offers: naam se hide
  if (!key && legacyName) {
    if (!offerConfig[legacyName]) throw new Error('Offer nahi mila');
    hiddenNames.add(legacyName);
    if (!(await saveHidden())) { hiddenNames.delete(legacyName); throw new Error('Delete nahi hua. Settings table banayi hai? (Setup SQL)'); }
    await dbDelete('offer_status', `offer_name=eq.${enc(legacyName)}`);
    return { message: 'Offer delete ho gaya' };
  }
  if (!/^[A-Za-z0-9]{1,10}$/.test(key)) throw new Error('Invalid key');
  const inDb = !!dbOffers[key], inCode = !!OFFERS[key];
  if (!inDb && !inCode) throw new Error('Offer nahi mila');
  const name = (dbOffers[key] || OFFERS[key]).name;
  if (inDb && !(await dbDelete('offers', `key=eq.${enc(key)}`))) throw new Error('Delete nahi hua');
  if (inCode && !hiddenKeys.has(key)) {
    hiddenKeys.add(key); hiddenNames.add(OFFERS[key].name);
    if (!(await saveHidden())) { hiddenKeys.delete(key); hiddenNames.delete(OFFERS[key].name); throw new Error('Delete nahi hua. Settings table banayi hai? (Setup SQL)'); }
  }
  await dbDelete('offer_status', `offer_name=eq.${enc(name)}`);
  await loadOffers();
  return { message: 'Offer delete ho gaya. Uska share link ab kaam nahi karega.' };
});
adminRoute('post', '/admin/offer/flag', async (req) => {
  const b = req.body || {};
  const name = String(b.name || '');
  const known = allOfferList().some(o => o.name === name) || offerConfig[name];
  if (!known) throw new Error('Offer nahi mila');
  if (b.flag === 'mode') {
    if (!['upi', 'wallet'].includes(b.value)) throw new Error('Galat type');
    offerFlags[name] = Object.assign({}, offerFlags[name], { mode: b.value });
    offerFlags[name].extra = Object.assign({}, offerFlags[name].extra, { paymentOptions: b.value === 'upi' ? 'UPI' : 'WALLET' });
  } else {
    if (!['ip', 'track', 'refer'].includes(b.flag) || typeof b.on !== 'boolean') throw new Error('Galat flag');
    offerFlags[name] = Object.assign({}, offerFlags[name], { [b.flag]: b.on });
  }
  if (!(await dbUpsert('settings', { k: 'offer_flags', v: JSON.stringify(offerFlags) }, 'k'))) throw new Error('DB me save nahi hua (settings table)');
  return { flags: offerFlags[name] };
});
adminRoute('post', '/admin/offer/content', async (req) => {
  const b = req.body || {};
  const name = String(b.name || '');
  const known = allOfferList().some(o => o.name === name) || offerConfig[name];
  if (!known) throw new Error('Offer nahi mila');
  const C = Object.assign({}, ((offerFlags[name] || {}).extra || {}).content || {});
  if (b.about !== undefined) C.about = String(b.about || '').slice(0, 1000);
  if (b.cbTerms !== undefined) C.cbTerms = String(b.cbTerms || '').slice(0, 2000);
  if (b.confirmValue !== undefined) { const cv = parseFloat(b.confirmValue); C.confirmValue = cv >= 0 && cv <= 9999 ? cv : CONTENT_DEFAULT.confirmValue; }
  if (b.confirmUnit !== undefined) C.confirmUnit = cUnit(b.confirmUnit);
  delete C.importantInfo;
  offerFlags[name] = Object.assign({}, offerFlags[name]);
  offerFlags[name].extra = Object.assign({}, offerFlags[name].extra, { content: C });
  if (!(await dbUpsert('settings', { k: 'offer_flags', v: JSON.stringify(offerFlags) }, 'k'))) throw new Error('DB me save nahi hua (settings table)');
  return { content: C };
});
adminRoute('post', '/admin/offer/mail', async (req) => {
  const b = req.body || {};
  const name = String(b.name || '');
  const known = allOfferList().some(o => o.name === name) || offerConfig[name];
  if (!known) throw new Error('Offer nahi mila');
  const raw = Array.isArray(b.events) ? b.events.slice(0, 50) : [];
  const clean = raw.map(x => (typeof x === 'string') ? { name: x.trim().toLowerCase(), subject: '', message: '' } : { name: String((x && x.name) || '').trim().toLowerCase(), subject: String((x && x.subject) || '').slice(0, 200), message: String((x && x.message) || '').slice(0, 800) }).filter(x => /^[a-z0-9_]{2,30}$/.test(x.name));
  offerFlags[name] = Object.assign({}, offerFlags[name]);
  offerFlags[name].extra = Object.assign({}, offerFlags[name].extra, { trackMail: b.on === true, trackMailEvents: clean, collectMail: b.collect !== false, showTracker: b.tracker !== false });
  if (!(await dbUpsert('settings', { k: 'offer_flags', v: JSON.stringify(offerFlags) }, 'k'))) throw new Error('DB me save nahi hua (settings table)');
  return { trackMail: offerFlags[name].extra.trackMail, trackMailEvents: offerFlags[name].extra.trackMailEvents };
});
adminRoute('post', '/admin/offer/status', async (req) => {
  const b = req.body || {};
  const name = String(b.name || '');
  const known = allOfferList().some(o => o.name === name) || offerConfig[name];
  if (!known) throw new Error('Offer nahi mila');
  const patch = {};
  if (typeof b.is_active === 'boolean') patch.is_active = b.is_active;
  if (typeof b.captcha === 'boolean') patch.captcha = b.captcha;
  if (!Object.keys(patch).length) throw new Error('Kuch change nahi bheja');
  const ex = await dbGet('offer_status', `offer_name=eq.${enc(name)}`);
  if (!Array.isArray(ex)) throw new Error('offer_status table error');
  if (ex.length > 0) {
    const rows = await dbPatchReturn('offer_status', `offer_name=eq.${enc(name)}`, patch);
    if (!rows.length) throw new Error('Save nahi hua' + (patch.captcha !== undefined ? '. SQL: ALTER TABLE offer_status ADD COLUMN IF NOT EXISTS captcha BOOLEAN DEFAULT true;' : ''));
  } else {
    if (!(await dbPostOk('offer_status', Object.assign({ offer_name: name, is_active: true }, patch)))) throw new Error('Save nahi hua');
  }
  return { message: 'Updated' };
});

// ---------- Settings ----------
adminRoute('get', '/admin/settings', async () => ({ settings: settingsSnapshot(), persisted: settingsTableOk }));
adminRoute('post', '/admin/settings', async (req) => {
  const b = req.body || {};
  const clean = {};
  const rng = (key, lo, hi) => {
    if (b[key] === undefined) return;
    const v = parseFloat(b[key]);
    if (isNaN(v) || v < lo || v > hi) throw new Error(`${key} ${lo} se ${hi} ke beech hona chahiye`);
    clean[key] = v;
  };
  rng('min_withdraw', 1, 10000); rng('withdraw_fee', 0, 1000); rng('cooldown_hours', 0, 720); rng('auto_payout_max', 0, 100000); rng('refer_new_amt', 0, 10000); rng('refer_ref_amt', 0, 10000);
  ['auto_payout_enabled', 'withdraw_enabled', 'maintenance', 'track_channel', 'ip_check', 'captcha_global', 'notify_users', 'refer_enabled', 'refer_custom'].forEach(k => { if (b[k] !== undefined) clean[k] = b[k] === true; });
  applySettings(clean);
  let persisted = true;
  for (const k of Object.keys(clean)) {
    if (!(await dbUpsert('settings', { k, v: String(clean[k]) }, 'k'))) persisted = false;
  }
  if (persisted) settingsTableOk = true;
  return { settings: settingsSnapshot(), persisted, message: persisted ? 'Settings save ho gayi' : 'Abhi chalu ho gayi par DB me save nahi hui (restart pe wapas purani). Setup SQL chalao.' };
});

// ---------- Broadcast ----------
let broadcastState = { running: false, total: 0, sent: 0, failed: 0, done: false, errors: {}, stopped: false, audience: 'all' };
let broadcastStop = false;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const escHtml = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function tgErrKind(desc) {
  const d = String(desc || '').toLowerCase();
  if (d.includes('blocked by the user')) return 'User ne bot block kiya';
  if (d.includes('deactivated')) return 'Account deactivated';
  if (d.includes('chat not found')) return 'Chat nahi mili (user ne bot start nahi kiya)';
  if (d.includes('parse entities')) return 'Formatting (HTML) galat';
  if (d.includes('too many requests')) return 'Telegram rate limit';
  return desc ? String(desc).slice(0, 60) : 'Network error';
}
async function tgSend(chat_id, text, opts) {
  opts = opts || {};
  const send = async (txt, html) => {
    const body = { chat_id, text: html ? txt : escHtml(txt), parse_mode: 'HTML', disable_web_page_preview: true };
    if (opts.button) body.reply_markup = { inline_keyboard: [[{ text: opts.button.text, url: opts.button.url }]] };
    const res = await fetchWithTimeout(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const j = await res.json().catch(() => ({}));
    return { ok: res.ok && j.ok !== false, description: j.description || '', retry: j.parameters && j.parameters.retry_after };
  };
  try {
    let r = await send(text, opts.html === true);
    for (let i = 0; i < 3 && !r.ok && r.retry; i++) { await sleep((r.retry + 1) * 1000); r = await send(text, opts.html === true); }
    if (!r.ok && /parse entities/i.test(r.description) && opts.html === true) r = await send(text, false); // HTML galat ho to plain text bhej do
    return r;
  } catch (e) { return { ok: false, description: e.message || 'network' }; }
}
async function audienceSets() {
  let users = await fetchAll('users', 'select=telegram_id,balance,blocked&order=telegram_id.asc', 100000);
  if (!users.length) users = await fetchAll('users', 'select=telegram_id,balance&order=telegram_id.asc', 100000);
  const wds = await fetchAll('withdrawals', 'select=telegram_id,status&order=id.asc', 100000);
  const withdrew = new Set(wds.filter(w => w.status !== 'cancelled').map(w => String(w.telegram_id)));
  const live = users.filter(u => /^\d+$/.test(String(u.telegram_id)) && u.blocked !== true);
  const ids = f => live.filter(f).map(u => String(u.telegram_id));
  return {
    all: ids(() => true),
    balance: ids(u => parseFloat(u.balance) > 0),
    withdraw_ready: ids(u => parseFloat(u.balance) >= MIN_WITHDRAW),
    never_withdrew: ids(u => !withdrew.has(String(u.telegram_id))),
    withdrew: ids(u => withdrew.has(String(u.telegram_id)))
  };
}
adminRoute('get', '/admin/broadcast/audiences', async () => {
  const a = await audienceSets();
  const out = {}; Object.keys(a).forEach(k => { out[k] = a[k].length; });
  return { audiences: out };
});
adminRoute('post', '/admin/broadcast', async (req) => {
  const b = req.body || {};
  const text = String(b.text || '').trim();
  if (text.length < 1 || text.length > 3500) throw new Error('Message 1 se 3500 characters ka hona chahiye');
  const html = b.html === true;
  let button = null;
  if (b.button_text || b.button_url) {
    const bt = String(b.button_text || '').trim().slice(0, 40), bu = String(b.button_url || '').trim();
    if (!bt || !/^https:\/\/[^\s]{4,300}$/.test(bu)) throw new Error('Button ke liye text aur https:// link dono do');
    button = { text: bt, url: bu };
  }
  if (b.test === true) {
    const r = await tgSend(ADMIN_ID, text, { html, button });
    if (!r.ok) throw new Error('Test fail: ' + tgErrKind(r.description) + (r.description ? ' (' + r.description + ')' : '') + '. Agar aapne main bot ko /start nahi kiya to pehle karo.');
    return { message: 'Test message aapko bhej diya' };
  }
  if (broadcastState.running) throw new Error('Pehle ka broadcast abhi chal raha hai');
  const aud = String(b.audience || 'all');
  let ids = [];
  if (aud === 'single') {
    const t = String(b.telegram_id || '').trim();
    if (!/^\d+$/.test(t)) throw new Error('Valid Telegram ID do');
    ids = [t];
  } else {
    const sets = await audienceSets();
    if (!sets[aud]) throw new Error('Audience galat hai');
    ids = sets[aud];
  }
  if (!ids.length) throw new Error('Is group me koi user nahi mila');
  broadcastStop = false;
  broadcastState = { running: true, total: ids.length, sent: 0, failed: 0, done: false, errors: {}, stopped: false, audience: aud };
  (async () => {
    let idx = 0;
    const worker = async () => {
      while (idx < ids.length && !broadcastStop) {
        const id = ids[idx++];
        const r = await tgSend(id, text, { html, button });
        if (r.ok) broadcastState.sent++;
        else { broadcastState.failed++; const k = tgErrKind(r.description); broadcastState.errors[k] = (broadcastState.errors[k] || 0) + 1; }
        await sleep(110);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    broadcastState.running = false; broadcastState.done = true; broadcastState.stopped = broadcastStop;
    await sendMsg(ADMIN_ID, `<b>📣 Broadcast ${broadcastStop ? 'stopped' : 'done'}</b>\n\n<b>✅ Sent: ${broadcastState.sent}</b>\n<b>❌ Failed: ${broadcastState.failed}</b>`);
  })().catch(e => { broadcastState.running = false; console.error('BROADCAST ERROR', e); });
  return { message: `${ids.length} users ko bhejna shuru`, total: ids.length };
});
adminRoute('post', '/admin/broadcast/stop', async () => { broadcastStop = true; return { message: 'Broadcast rok rahe hain' }; });
adminRoute('get', '/admin/broadcast/status', async () => ({ broadcast: broadcastState }));


// ---------- Activity ----------
adminRoute('get', '/admin/activity', async (req) => {
  const type = String(req.query.type || 'conversions');
  const offer = String(req.query.offer || '').trim().slice(0, 40);
  const of = offer ? `&offer_name=ilike.*${enc(offer.replace(/[^\w .&+-]/g, ''))}*` : '';
  if (type === 'clicks') {
    const rows = await dbGet('clicks', `select=*&order=created_at.desc&limit=100${of}`);
    if (!Array.isArray(rows)) throw new Error('Clicks load nahi hue');
    return { type, rows: rows.map(r => ({ click_id: r.click_id, offer_name: r.offer_name, created_at: r.created_at, ip: r.ip || '' })) };
  }
  const rows = await dbGet('conversions', `select=*&order=id.desc&limit=100${of}`);
  if (!Array.isArray(rows)) throw new Error('Conversions load nahi hue');
  return { type: 'conversions', rows: rows.map(r => ({ click_id: r.click_id, offer_name: r.offer_name, amount: r.amount, event: r.event, phone: r.telegram_id, track_time: r.track_time })) };
});

// ---------- Helpers for reports ----------
async function fetchAll(table, filter, max) {
  max = max || 20000;
  const out = [];
  for (let off = 0; off < max; off += 1000) {
    const rows = await dbGet(table, `${filter}&limit=1000&offset=${off}`);
    if (!Array.isArray(rows)) break;
    for (const r of rows) out.push(r);
    if (rows.length < 1000) break;
  }
  return out;
}
const istDay = ms => new Date(ms + 19800000).toISOString().slice(0, 10);
function rowTime(r) {
  const v = r.created_at || r.track_time;
  if (!v) return NaN;
  let t = Date.parse(v);
  if (!isNaN(t)) return t;
  const m = String(v).match(/(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return NaN;
  let h = parseInt(m[4]); if (m[7]) { const pm = m[7].toLowerCase() === 'pm'; if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  return Date.UTC(parseInt(m[3]), parseInt(m[2]) - 1, parseInt(m[1]), h, parseInt(m[5]), parseInt(m[6] || 0)) - 19800000;
}
const phoneOf = cid => String(cid || '').slice(0, 10);

// ---------- Audit log ----------
let adminLog = [];
let adminLogTimer = null;
function auditLog(path, b) {
  const d = {};
  ['request_id', 'telegram_id', 'amount', 'name', 'key', 'blocked', 'is_active', 'captcha', 'reason', 'audience', 'test', 'click_id', 'event', 'type',
    'min_withdraw', 'withdraw_fee', 'cooldown_hours', 'auto_payout_max', 'auto_payout_enabled', 'withdraw_enabled', 'maintenance', 'track_channel', 'ip_check', 'captcha_global', 'notify_users', 'refer_enabled', 'refer_custom', 'refer_new_amt', 'refer_ref_amt', 'upi_id', 'ids', 'form_id', 'action', 'title', 'utr', 'flag', 'on', 'value', 'mode'].forEach(k => { if (b[k] !== undefined) d[k] = String(b[k]).slice(0, 60); });
  if (b.text) d.text_len = String(b.text).length;
  adminLog.unshift({ t: new Date().toISOString(), a: path.replace('/admin/', ''), d });
  if (adminLog.length > 150) adminLog.length = 150;
  clearTimeout(adminLogTimer);
  adminLogTimer = setTimeout(() => { dbUpsert('settings', { k: 'admin_log', v: JSON.stringify(adminLog) }, 'k').catch(() => {}); }, 3000);
}
adminRoute('get', '/admin/log', async () => ({ log: adminLog }));

// ---------- Analytics (charts + offer report) ----------
adminRoute('get', '/admin/analytics', async (req) => {
  let days = Math.min(120, Math.max(1, parseInt(req.query.days) || 7));
  let startMs = Date.parse(istTodayStartISO()) - (days - 1) * 86400000;
  const dre = /^\d{4}-\d{2}-\d{2}$/;
  if (dre.test(String(req.query.from || '')) && dre.test(String(req.query.to || ''))) {
    const a = Date.parse(req.query.from + 'T00:00:00+05:30'), b2 = Date.parse(req.query.to + 'T00:00:00+05:30');
    if (!isNaN(a) && !isNaN(b2) && b2 >= a) { startMs = a; days = Math.min(120, Math.round((b2 - a) / 86400000) + 1); }
  }
  const endMs = startMs + days * 86400000;
  const since = enc(new Date(startMs).toISOString());
  const [clicks, convs, wds] = await Promise.all([
    fetchAll('clicks', `select=click_id,offer_name,created_at&created_at=gte.${since}&order=created_at.asc`),
    fetchAll('conversions', 'select=*&order=id.desc'),
    fetchAll('withdrawals', `select=amount,status,created_at&created_at=gte.${since}&order=created_at.asc`)
  ]);
  const series = {};
  for (let i = 0; i < days; i++) { const k = istDay(startMs + i * 86400000); series[k] = { d: k, clicks: 0, conversions: 0, payout: 0, withdrawn: 0 }; }
  const offers = {};
  const O = n => offers[n] || (offers[n] = { name: n, clicks: 0, converted: new Set(), conversions: 0, payout: 0, events: {} });
  const clickIds = new Set();
  let totalClicks = 0;
  clicks.forEach(c => { const t = rowTime(c); if (isNaN(t) || t < startMs || t >= endMs) return; const k = istDay(t); if (series[k]) series[k].clicks++; clickIds.add(c.click_id); O(c.offer_name || '?').clicks++; totalClicks++; });
  let totalConv = 0, totalPay = 0;
  convs.forEach(c => {
    const t = rowTime(c); if (isNaN(t) || t < startMs || t >= endMs) return;
    const amt = parseFloat(c.amount) || 0, k = istDay(t);
    if (series[k]) { series[k].conversions++; series[k].payout += amt; }
    const o = O(c.offer_name || '?'); o.conversions++; o.payout += amt; o.events[c.event || '?'] = (o.events[c.event || '?'] || 0) + 1;
    if (clickIds.has(c.click_id)) o.converted.add(c.click_id);
    totalConv++; totalPay += amt;
  });
  let totalWd = 0;
  wds.forEach(w => { if (w.status !== 'paid') return; const t = rowTime(w); if (isNaN(t) || t < startMs || t >= endMs) return; const k = istDay(t); const a = parseFloat(w.amount) || 0; if (series[k]) series[k].withdrawn += a; totalWd += a; });
  const offerRows = Object.values(offers).map(o => ({ name: o.name, clicks: o.clicks, converted: o.converted.size, conversions: o.conversions, payout: Math.round(o.payout * 100) / 100, rate: o.clicks ? Math.round(o.converted.size / o.clicks * 1000) / 10 : 0, events: o.events }))
    .sort((a, b) => b.payout - a.payout || b.clicks - a.clicks);
  const rows = Object.values(series).map(r => ({ d: r.d, clicks: r.clicks, conversions: r.conversions, payout: Math.round(r.payout * 100) / 100, withdrawn: Math.round(r.withdrawn * 100) / 100 }));
  return { days, series: rows, offers: offerRows, totals: { clicks: totalClicks, conversions: totalConv, payout: Math.round(totalPay * 100) / 100, withdrawn: Math.round(totalWd * 100) / 100 } };
});

// ---------- Fraud alerts ----------
adminRoute('get', '/admin/fraud', async () => {
  const since = enc(new Date(Date.now() - 7 * 86400000).toISOString());
  const dayAgo = Date.now() - 86400000;
  const getClicks = async () => { const r = await fetchAll('clicks', `select=*&created_at=gte.${since}&order=created_at.desc`, 10000); return r; };
  const [clicks, users] = await Promise.all([
    getClicks(),
    fetchAll('users', 'select=*&order=telegram_id.asc', 20000)
  ]);
  const byPhone = {};
  users.forEach(u => { if (u.phone) (byPhone[u.phone] = byPhone[u.phone] || []).push(u); });
  const uRef = u => ({ telegram_id: String(u.telegram_id), name: u.name || 'User', blocked: u.blocked === true });
  const alerts = [];
  const ipPhones = {}, phoneClicks = {};
  clicks.forEach(c => {
    const ph = phoneOf(c.click_id);
    if (c.ip) (ipPhones[c.ip] = ipPhones[c.ip] || new Set()).add(ph);
    if (rowTime(c) >= dayAgo) phoneClicks[ph] = (phoneClicks[ph] || 0) + 1;
  });
  Object.keys(ipPhones).forEach(ip => {
    const n = ipPhones[ip].size; if (n < 4) return;
    const us = []; ipPhones[ip].forEach(ph => (byPhone[ph] || []).forEach(u => us.push(uRef(u))));
    alerts.push({ id: 'ip:' + ip, type: 'shared_ip', severity: n >= 8 ? 'high' : 'med', title: n + ' different numbers from one network', detail: 'IP ' + ip + ' (last 7 days)', users: us.slice(0, 8) });
  });
  Object.keys(phoneClicks).forEach(ph => {
    const n = phoneClicks[ph]; if (n < 10) return;
    alerts.push({ id: 'ph:' + ph, type: 'click_spam', severity: n >= 25 ? 'high' : 'med', title: n + ' clicks in 24 hours', detail: 'Number ' + ph, users: (byPhone[ph] || []).map(uRef).slice(0, 3) });
  });
  const upiMap = {};
  users.forEach(u => { const k = String(u.upi_id || '').trim().toLowerCase(); if (k) (upiMap[k] = upiMap[k] || []).push(u); });
  Object.keys(upiMap).forEach(k => { const g = upiMap[k]; if (g.length < 2) return; alerts.push({ id: 'upi:' + k, type: 'shared_upi', severity: g.length >= 3 ? 'high' : 'med', title: g.length + ' accounts use the same UPI', detail: k, users: g.map(uRef).slice(0, 8) }); });
  Object.keys(byPhone).forEach(ph => { const g = byPhone[ph]; if (g.length < 2) return; alerts.push({ id: 'dup:' + ph, type: 'shared_phone', severity: 'med', title: g.length + ' Telegram accounts, same number', detail: 'Number ' + ph, users: g.map(uRef).slice(0, 8) }); });
  const rank = { high: 0, med: 1 };
  alerts.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { alerts: alerts.slice(0, 80), scanned: { clicks: clicks.length, users: users.length } };
});

// ---------- Missing conversions ----------
adminRoute('get', '/admin/missing', async (req) => {
  const hours = Math.min(168, Math.max(1, parseInt(req.query.hours) || 48));
  const minAgeMs = 30 * 60000;
  const since = enc(new Date(Date.now() - hours * 3600000).toISOString());
  const [clicks, convs] = await Promise.all([
    fetchAll('clicks', `select=click_id,offer_name,created_at&created_at=gte.${since}&order=created_at.desc`, 10000),
    fetchAll('conversions', 'select=click_id,event,offer_name&order=id.desc', 30000)
  ]);
  const got = {};
  convs.forEach(c => { (got[c.click_id] = got[c.click_id] || new Set()).add(String(c.event || '')); });
  const rows = [], sum = {};
  clicks.forEach(c => {
    const t = rowTime(c); if (isNaN(t) || Date.now() - t < minAgeMs) return;
    const s = sum[c.offer_name] || (sum[c.offer_name] = { name: c.offer_name, clicks: 0, none: 0, partial: 0 });
    s.clicks++;
    const ev = got[c.click_id];
    if (!ev) { s.none++; rows.push({ click_id: c.click_id, phone: phoneOf(c.click_id), offer: c.offer_name, created_at: c.created_at, status: 'none', got: [] }); return; }
    const cfg = offerCfgByName(c.offer_name);
    if (cfg && cfg.events && cfg.events.length > 1) {
      const names = cfg.events.map(e => e.name.toLowerCase());
      const have = [...ev].map(e => e.toLowerCase());
      if (names.some(n => !have.includes(n))) { s.partial++; rows.push({ click_id: c.click_id, phone: phoneOf(c.click_id), offer: c.offer_name, created_at: c.created_at, status: 'partial', got: [...ev] }); }
    }
  });
  const offers = Object.values(sum).map(s => Object.assign(s, { none_pct: s.clicks ? Math.round(s.none / s.clicks * 100) : 0 })).sort((a, b) => b.none - a.none);
  return { hours, offers, rows: rows.slice(0, 300), total_rows: rows.length };
});

// ---------- Postback info (real URL for the admin panel to show/copy) ----------
adminRoute('get', '/admin/postback/info', async (req) => {
  const host = req.get('x-forwarded-host') || req.get('host') || '';
  const proto = req.get('x-forwarded-proto') || 'https';
  const base = host ? `${proto}://${host}` : '';
  return { url: `${base}/postback?click_id={clickid}&event={event}&token=${POSTBACK_TOKEN}`, token: POSTBACK_TOKEN };
});
// ---------- Postback tester ----------
// click_id "upi..." se shuru ho to naya UPI offerwall system use hota hai (upi_clicks/upi_events),
// warna purana legacy system (clicks/conversions) — real /postback handler bhi isi tarah branch karta hai.
adminRoute('get', '/admin/postback/lookup', async (req) => {
  const id = String(req.query.click_id || '').trim();
  if (!/^[A-Za-z0-9]{6,60}$/.test(id)) throw new Error('Click ID galat hai');
  if (id.toLowerCase().startsWith('upi')) {
    const [cl, cv] = await Promise.all([
      dbGet('upi_clicks', `click_id=eq.${enc(id)}&select=click_id,upi_id,offer_name,created_at&limit=1`),
      dbGet('upi_events', `click_id=eq.${enc(id)}&select=event,amount,offer_name&order=id.desc&limit=20`)
    ]);
    const click = Array.isArray(cl) && cl[0] ? cl[0] : null;
    const cfg = click ? offerCfgByName(click.offer_name) : null;
    return { click, conversions: Array.isArray(cv) ? cv : [], events: cfg && cfg.events ? cfg.events : [], system: 'upi' };
  }
  const [cl, cv] = await Promise.all([
    dbGet('clicks', `click_id=eq.${enc(id)}&select=*&limit=1`),
    dbGet('conversions', `click_id=eq.${enc(id)}&select=event,amount,offer_name&order=id.desc&limit=20`)
  ]);
  const click = Array.isArray(cl) && cl[0] ? cl[0] : null;
  const cfg = click ? offerCfgByName(click.offer_name) : null;
  return { click, conversions: Array.isArray(cv) ? cv : [], events: cfg && cfg.events ? cfg.events : [], system: 'legacy' };
});
adminRoute('post', '/admin/postback/test', async (req) => {
  const b = req.body || {};
  const id = String(b.click_id || '').trim(), ev = String(b.event || '').trim();
  if (!/^[A-Za-z0-9]{6,60}$/.test(id)) throw new Error('Click ID galat hai');
  if (!/^[A-Za-z0-9_ .+-]{1,40}$/.test(ev)) throw new Error('Event naam galat hai');
  const isUpi = id.toLowerCase().startsWith('upi');
  const table = isUpi ? 'upi_events' : 'conversions';
  const before = await dbCount(table, `click_id=eq.${enc(id)}`);
  let url = `http://127.0.0.1:${process.env.PORT || 3000}/postback?click_id=${enc(id)}&event=${enc(ev)}&token=${enc(POSTBACK_TOKEN)}`;
  const amt = parseFloat(b.amount); if (!isNaN(amt) && amt > 0 && amt <= 10000) url += `&amount=${amt}`;
  let text = '';
  try { const r = await fetchWithTimeout(url); text = (await r.text()).slice(0, 120); } catch (e) { throw new Error('Postback chalane me error: ' + e.message); }
  await sleep(2000);
  const after = await dbCount(table, `click_id=eq.${enc(id)}`);
  const rows = await dbGet(table, `click_id=eq.${enc(id)}&select=event,amount,offer_name&order=id.desc&limit=5`);
  return { response: text, credited: after > before, conversions: Array.isArray(rows) ? rows : [], message: after > before ? 'Postback kaam kiya. Conversion save ho gaya.' : 'Postback gaya par naya conversion nahi bana (duplicate ya event match nahi hua).' };
});

// ---------- CSV export ----------
adminRoute('get', '/admin/export', async (req) => {
  const type = String(req.query.type || '');
  const cfg = { users: ['users', 'order=telegram_id.asc'], withdrawals: ['withdrawals', 'order=id.desc'], conversions: ['conversions', 'order=id.desc'], clicks: ['clicks', 'order=created_at.desc'] }[type];
  if (!cfg) throw new Error('Type galat hai');
  const rows = await fetchAll(cfg[0], `select=*&${cfg[1]}`, type === 'clicks' ? 5000 : 20000);
  const bad = /pass|secret|token|pin|hash/i;
  const keys = rows.length ? Object.keys(rows[0]).filter(k => !bad.test(k)) : [];
  const q = v => { const t = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v)); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const csv = [keys.join(',')].concat(rows.map(r => keys.map(k => q(r[k])).join(','))).join('\n');
  return { filename: `cashflix-${type}-${istDay(Date.now())}.csv`, csv, rows: rows.length };
});



// ---------- Live logs ----------
adminRoute('get', '/admin/logs', async (req) => {
  const after = parseInt(req.query.after) || 0;
  let rows = LOGBUF.filter(l => l.id > after);
  if (!after) rows = rows.slice(-250);
  return { logs: rows.slice(-400), last: logSeq };
});

// ---------- Report (leads in a date range) ----------
adminRoute('get', '/admin/report', async (req) => {
  const dre = /^\d{4}-\d{2}-\d{2}$/;
  const from = String(req.query.from || ''), to = String(req.query.to || '');
  if (!dre.test(from) || !dre.test(to)) throw new Error('Dates galat hain');
  const startMs = Date.parse(from + 'T00:00:00+05:30'), endMs = Date.parse(to + 'T00:00:00+05:30') + 86400000;
  if (isNaN(startMs) || isNaN(endMs) || endMs <= startMs || endMs - startMs > 122 * 86400000) throw new Error('Date range 120 din se zyada nahi ho sakti');
  const offer = String(req.query.offer || '').trim().slice(0, 40);
  const cap = Math.min(20000, Math.max(50, parseInt(req.query.limit) || 300));
  const since = enc(new Date(startMs).toISOString());
  const [convs, clicks] = await Promise.all([
    fetchAll('conversions', 'select=*&order=id.desc', 50000),
    fetchAll('clicks', `select=click_id,offer_name,created_at&created_at=gte.${since}&order=created_at.asc`, 60000)
  ]);
  let nClicks = 0;
  clicks.forEach(c => { const t = rowTime(c); if (isNaN(t) || t < startMs || t >= endMs) return; if (offer && c.offer_name !== offer) return; nClicks++; });
  const rows = [], sum = {};
  let leads = 0, earned = 0;
  convs.forEach(c => {
    const t = rowTime(c); if (isNaN(t) || t < startMs || t >= endMs) return;
    if (offer && c.offer_name !== offer) return;
    const amt = parseFloat(c.amount) || 0;
    leads++; earned += amt;
    const k = (c.offer_name || '?') + '|' + (c.event || '?');
    const r = sum[k] || (sum[k] = { offer: c.offer_name || '?', event: c.event || '?', count: 0, amount: 0 });
    r.count++; r.amount += amt;
    rows.push({ t, time: new Date(t).toISOString(), offer: c.offer_name || '?', event: c.event || '?', phone: String(c.telegram_id || ''), amount: amt, click_id: c.click_id || '' });
  });
  rows.sort((a, b) => b.t - a.t);
  const summary = Object.values(sum).map(r => ({ offer: r.offer, event: r.event, count: r.count, amount: Math.round(r.amount * 100) / 100 })).sort((a, b) => b.amount - a.amount);
  return { from, to, offer, totals: { clicks: nClicks, leads, earned: Math.round(earned * 100) / 100, cvr: nClicks ? Math.round(leads / nClicks * 1000) / 10 : 0 }, summary, rows: rows.slice(0, cap).map(r => ({ time: r.time, offer: r.offer, event: r.event, phone: r.phone, amount: r.amount, click_id: r.click_id })), total_rows: rows.length };
});

// ---------- Admin: UPI payouts (manual distribution) + Refer tracker ----------
adminRoute('get', '/admin/upi/pending', async () => {
  const rows = await fetchAll('upi_payouts', 'select=*&status=in.(pending,failed,processing)&order=id.asc');
  const g = {};
  rows.forEach(r => {
    const x = g[r.upi_id] = g[r.upi_id] || { upi: r.upi_id, total: 0, count: 0, oldest: r.created_at, items: [], processing: 0, failed: 0 };
    if (r.status === 'processing') x.processing++; if (r.status === 'failed') x.failed++;
    x.total = r2(x.total + (Number(r.amount) || 0)); x.count++;
    x.items.push({ id: r.id, click_id: r.click_id, offer: r.offer_name, event: r.event, amount: Number(r.amount) || 0, kind: r.kind, time: r.created_at, status: r.status });
  });
  const groups = Object.values(g).sort((a, b) => b.total - a.total);
  const today = istDay(Date.now());
  const paid = await fetchAll('upi_payouts', 'select=amount,paid_at&status=eq.paid&order=id.desc', 5000);
  const paidToday = r2(paid.filter(p => p.paid_at && istDay(new Date(p.paid_at).getTime()) === today).reduce((a, b) => a + (Number(b.amount) || 0), 0));
  return { groups, pending_total: r2(groups.reduce((a, b) => a + b.total, 0)), pending_count: rows.length, paid_today: paidToday, paid_total: r2(paid.reduce((a, b) => a + (Number(b.amount) || 0), 0)) };
});
adminRoute('get', '/admin/upi/payouts', async (req) => {
  const st = String(req.query.status || '');
  const q = String(req.query.q || '').trim().toLowerCase().replace(/[^a-z0-9._@-]/g, '');
  const off = Math.max(0, parseInt(req.query.offset) || 0);
  let f = 'select=*&order=created_at.desc,id.desc&limit=30&offset=' + off;
  if (['pending', 'paid', 'cancelled', 'failed', 'processing'].includes(st)) f += '&status=eq.' + st;
  if (q) f += '&upi_id=ilike.*' + enc(q) + '*';
  const rows = await dbGet('upi_payouts', f);
  if (!Array.isArray(rows)) throw new Error('upi_payouts table nahi mili. Setup SQL chalao.');
  return { rows, has_more: rows.length === 30 };
});

// ---- UPI payouts via gateway ----
async function upiSettle(orderId, result, utr, upi, total) {
  if (result === 'SUCCESS') {
    const rows = await dbPatchReturn('upi_payouts', `order_id=eq.${enc(orderId)}&status=eq.processing`, { status: 'paid', paid_at: new Date().toISOString(), utr: utr || null });
    if (!rows.length) return;
    await sendMsg(ADMIN_ID, `<b>✅ UPI payout done — ₹${fmtAmt(rows.reduce((a, r) => a + (Number(r.amount) || 0), 0))} → ${upi}</b>${utr ? `\n<b>🧾 UTR: ${utr}</b>` : ''}`);
  } else {
    const rows = await dbPatchReturn('upi_payouts', `order_id=eq.${enc(orderId)}&status=eq.processing`, { status: 'failed' });
    if (!rows.length) return;
    await sendMsg(ADMIN_ID, `<b>❌ UPI payout failed — ₹${fmtAmt(rows.reduce((a, r) => a + (Number(r.amount) || 0), 0))} → ${upi}</b>\n<b>Panel me UPI payouts → Failed se dobara try kar sakte ho.</b>`);
  }
}
async function upiPayNow(upi, extraFilter = '') {
  if (!GW_ID || !GW_SECRET) throw new Error('Gateway keys set nahi hain (GATEWAY_CLIENT_ID / SECRET)');
  if (!UPI_RE.test(upi)) throw new Error('UPI sahi nahi');
  const orderId = 'upo_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const claimed = await dbPatchReturn('upi_payouts', `upi_id=eq.${enc(upi)}&status=in.(pending,failed)${extraFilter}`, { status: 'processing', order_id: orderId });
  if (!claimed.length) throw new Error('Is UPI ka koi pending payout nahi');
  const total = r2(claimed.reduce((a, r) => a + (Number(r.amount) || 0), 0));
  if (total <= 0) { await upiSettle(orderId, 'FAILED', '', upi, total); throw new Error('Amount 0'); }
  // @wallet ID = wallet user (phone@wallet): gateway par nahi, seedha user ke wallet balance mein credit
  if (/@wallet$/i.test(upi)) {
    const phone = upi.split('@')[0].replace(/\D/g, '');
    const us = phone ? await dbGet('users', `phone=eq.${phone}`) : null;
    if (!Array.isArray(us) || !us.length) { await upiSettle(orderId, 'FAILED', '', upi, total); throw new Error('Wallet user nahi mila: ' + phone); }
    const u = us[0];
    const newBal = r2(parseFloat(u.balance || 0) + total), newLife = r2(parseFloat(u.lifetime_earnings || 0) + total);
    await dbPatch('users', `phone=eq.${phone}`, { balance: newBal, lifetime_earnings: newLife });
    const done = await dbPatchReturn('upi_payouts', `order_id=eq.${enc(orderId)}&status=eq.processing`, { status: 'paid', paid_at: new Date().toISOString(), utr: 'WALLET' });
    if (!done.length) return { message: 'Wallet me credit ho gaya, lekin status update nahi hua. Check karein', paid: true, total };
    if (NOTIFY_USERS && u.telegram_id) await sendMsg(u.telegram_id, `<b>🧿 Cashback Credited 🧿</b>\n\n<b>💶 Amount  = ${fmtAmt(total)}</b>\n<b>💰 Updated Balance = ${newBal.toFixed(2)}</b>`);
    await sendMsg(ADMIN_ID, `<b>✅ Wallet me credit — ₹${fmtAmt(total)} → ${phone}</b>`);
    return { message: `₹${fmtAmt(total)} wallet me credit ho gaya ✅`, paid: true, total };
  }
  let r;
  try { r = await gwPayout(orderId, total, upi); }
  catch (e) { console.error('UPI GW ERROR', e.message); return { message: `₹${fmtAmt(total)} processing me hai, status thodi der me update hoga`, processing: true, total }; }
  const n = gwNorm(r.body);
  if (n.st === 'SUCCESS') { await upiSettle(orderId, 'SUCCESS', n.utr, upi, total); return { message: `₹${fmtAmt(total)} gateway se pay ho gaya ✅`, paid: true, total }; }
  if (n.st === 'FAILED' || (r.http >= 400 && r.http < 500)) { await upiSettle(orderId, 'FAILED', '', upi, total); throw new Error('Gateway ne reject kiya: ' + (((r.body || {}).message) || (((r.body || {}).data || {}).message) || 'unknown')); }
  return { message: `₹${fmtAmt(total)} processing me hai, status auto update hoga`, processing: true, total };
}
adminRoute('post', '/admin/upi/approve', async (req) => upiPayNow(String((req.body || {}).upi_id || '').toLowerCase()));
adminRoute('post', '/admin/upi/pay', async (req) => {
  const b = req.body || {};
  const utr = String(b.utr || '').trim().slice(0, 40);
  let filter;
  if (Array.isArray(b.ids) && b.ids.length) {
    const ids = b.ids.map(x => parseInt(x)).filter(x => x > 0).slice(0, 500);
    if (!ids.length) throw new Error('Galat ids');
    filter = `id=in.(${ids.join(',')})&status=in.(pending,failed)`;
  } else if (b.upi_id && UPI_RE.test(String(b.upi_id).toLowerCase())) filter = `upi_id=eq.${enc(String(b.upi_id).toLowerCase())}&status=in.(pending,failed)`;
  else throw new Error('UPI ya ids chahiye');
  // raw PATCH: Supabase ka asli error (jaise column missing) ab message me dikhega
  const pres = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/upi_payouts?${filter}`, {
    method: 'PATCH',
    headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
    body: JSON.stringify({ status: 'paid', paid_at: new Date().toISOString(), utr: utr || null })
  });
  const pj = await pres.json().catch(() => null);
  if (!Array.isArray(pj)) throw new Error('Supabase error: ' + JSON.stringify(pj).slice(0, 240));
  const done = pj;
  if (!done.length) {
    // batao ki row ka current status kya hai (paid/processing/cancelled ya DB me nahi)
    let info = '';
    if (Array.isArray(b.ids) && b.ids.length) {
      const ids2 = b.ids.map(x => parseInt(x)).filter(x => x > 0).slice(0, 20);
      const cur = ids2.length ? await dbGet('upi_payouts', `id=in.(${ids2.join(',')})&select=id,status`) : [];
      info = Array.isArray(cur) && cur.length ? ' (' + cur.map(c => '#' + c.id + ': ' + c.status).join(', ') + ')' : ' (row DB me nahi mili)';
    }
    throw new Error('Koi pending payout nahi mila' + info);
  }
  return { count: done.length, total: r2(done.reduce((a, r) => a + (Number(r.amount) || 0), 0)), message: `${done.length} payout paid mark ho gaye` };
});
adminRoute('post', '/admin/upi/cancel', async (req) => {
  const ids = ((req.body || {}).ids || []).map(x => parseInt(x)).filter(x => x > 0).slice(0, 500);
  if (!ids.length) throw new Error('Ids chahiye');
  const done = await dbPatchReturn('upi_payouts', `id=in.(${ids.join(',')})&status=in.(pending,failed)`, { status: 'cancelled' });
  return { count: done.length, message: `${done.length} payout cancel ho gaye` };
});
// ---------- Admin: UPI conversions (recent events) ----------
adminRoute('get', '/admin/upi/conversions', async (req) => {
  const limit = Math.min(60, Math.max(1, parseInt(req.query.limit) || 30)), offset = Math.max(0, parseInt(req.query.offset) || 0);
  const q = String(req.query.q || '').trim().toLowerCase().replace(/[^a-z0-9._@-]/g, '').slice(0, 40);
  const ev = await dbGet('upi_events', `select=id,click_id,upi_id,offer_name,event,amount,track_time&order=id.desc&limit=${limit + 1}&offset=${offset}` + (q ? `&upi_id=ilike.*${enc(q)}*` : ''));
  if (!Array.isArray(ev)) throw new Error('UPI tables setup nahi hain (Settings -> Setup SQL)');
  const page = ev.slice(0, limit), ids = [...new Set(page.map(e => e.click_id).filter(Boolean))];
  const inList = ids.length ? `in.(${ids.map(enc).join(',')})` : null;
  const clicks = inList ? await dbGet('upi_clicks', `select=click_id,ref_code,created_at&click_id=${inList}`) : [];
  const refPay = inList ? await dbGet('upi_payouts', `select=click_id,amount,upi_id,kind&kind=in.(refer_ref,refer_new)&click_id=${inList}`) : [];
  const cm = {}; (Array.isArray(clicks) ? clicks : []).forEach(c => { cm[c.click_id] = c; });
  const codes = [...new Set(Object.values(cm).map(c => c.ref_code).filter(Boolean))];
  const users = codes.length ? await dbGet('upi_users', `select=upi_id,code&code=in.(${codes.map(enc).join(',')})`) : [];
  const byCode = {}; (Array.isArray(users) ? users : []).forEach(u => { byCode[u.code] = u.upi_id; });
  const rp = {}; (Array.isArray(refPay) ? refPay : []).forEach(x => { if (x.kind === 'refer_ref') rp[x.click_id] = r2((rp[x.click_id] || 0) + (Number(x.amount) || 0)); });
  return {
    has_more: ev.length > limit,
    rows: page.map(e => { const c = cm[e.click_id] || {}; return { id: e.id, click_id: e.click_id, upi: e.upi_id, offer: e.offer_name, event: e.event, amount: Number(e.amount) || 0, click_time: c.created_at || null, track_time: e.track_time, refer_upi: c.ref_code ? (byCode[c.ref_code] || null) : null, refer_amt: rp[e.click_id] || 0 }; })
  };
});
// ---------- Admin: pay any UPI right now through the gateway ----------
adminRoute('post', '/admin/upi/payout-now', async (req) => {
  if (!GW_ID || !GW_SECRET) throw new Error('Gateway keys are not set (GATEWAY_CLIENT_ID / SECRET)');
  const b = req.body || {};
  const upi = String(b.upi || '').trim().toLowerCase();
  if (!UPI_RE.test(upi)) throw new Error('Enter a valid UPI ID');
  const amount = r2(parseFloat(b.amount));
  if (!(amount >= 1)) throw new Error('Minimum amount is ₹1');
  if (amount > 50000) throw new Error('Maximum ₹50,000 per payment');
  const note = String(b.note || '').trim().slice(0, 60);
  const orderId = 'upo_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const row = await dbInsertReturn('upi_payouts', { upi_id: upi, offer_name: 'Manual payment', event: note || 'Manual payment', amount, kind: 'manual', status: 'processing', order_id: orderId });
  if (!(row && row.id)) throw new Error('Could not create the payment record. Run the Setup SQL.');
  let r;
  try { r = await gwPayout(orderId, amount, upi); }
  catch (e) { console.error('MANUAL PAY GW ERROR', e.message); return { status: 'processing', order_id: orderId, amount, upi, message: 'Request sent. Status will update shortly.' }; }
  const n = gwNorm(r.body);
  if (n.st === 'SUCCESS') { await upiSettle(orderId, 'SUCCESS', n.utr, upi, amount); return { status: 'success', order_id: orderId, amount, upi, utr: n.utr || '', message: 'Payment successful' }; }
  if (n.st === 'FAILED' || (r.http >= 400 && r.http < 500)) {
    const why = ((r.body || {}).message) || (((r.body || {}).data || {}).message) || 'Rejected by the gateway';
    await upiSettle(orderId, 'FAILED', '', upi, amount);
    return { status: 'failed', order_id: orderId, amount, upi, message: String(why).slice(0, 160) };
  }
  return { status: 'processing', order_id: orderId, amount, upi, message: 'Payment is being processed. Status will update automatically.' };
});
adminRoute('get', '/admin/upi/payout-status', async (req) => {
  const oid = String(req.query.order_id || '').replace(/[^a-z0-9_]/gi, '').slice(0, 40);
  const rows = await dbGet('upi_payouts', `order_id=eq.${enc(oid)}&select=status,utr,amount,upi_id&limit=1`);
  if (!Array.isArray(rows) || !rows[0]) throw new Error('Payment not found');
  let x = rows[0];
  if (x.status === 'processing') {
    try { const r = await gwStatus(oid), n = gwNorm(r.body);
      if (n.st === 'SUCCESS') { await upiSettle(oid, 'SUCCESS', n.utr, x.upi_id, x.amount); x = { ...x, status: 'paid', utr: n.utr || '' }; }
      else if (n.st === 'FAILED') { await upiSettle(oid, 'FAILED', '', x.upi_id, x.amount); x = { ...x, status: 'failed' }; }
    } catch (e) {}
  }
  return { status: x.status === 'paid' ? 'success' : x.status, utr: x.utr || '', amount: Number(x.amount) || 0, upi: x.upi_id };
});
adminRoute('get', '/admin/refer', async () => {
  const refs = await fetchAll('referrals', 'select=*&order=id.desc', 5000);
  const pays = await fetchAll('upi_payouts', 'select=upi_id,amount,kind,status&kind=in.(refer_new,refer_ref)', 5000);
  const top = {};
  refs.forEach(r => { const t = top[r.referrer_upi] = top[r.referrer_upi] || { upi: r.referrer_upi, friends: 0, rewarded: 0, earned: 0 }; t.friends++; if (r.status === 'rewarded') t.rewarded++; });
  pays.filter(p => p.kind === 'refer_ref' && p.status !== 'cancelled').forEach(p => { if (top[p.upi_id]) top[p.upi_id].earned = r2(top[p.upi_id].earned + (Number(p.amount) || 0)); });
  const bonus = pays.filter(p => p.status !== 'cancelled').reduce((a, b) => a + (Number(b.amount) || 0), 0);
  const bonusPending = pays.filter(p => p.status === 'pending').reduce((a, b) => a + (Number(b.amount) || 0), 0);
  return {
    settings: { refer_custom: REFER_CUSTOM, refer_enabled: REFER_ENABLED, refer_new_amt: REFER_NEW_AMT, refer_ref_amt: REFER_REF_AMT },
    totals: { referrals: refs.length, rewarded: refs.filter(r => r.status === 'rewarded').length, pending: refs.filter(r => r.status === 'pending').length, bonus: r2(bonus), bonus_pending: r2(bonusPending) },
    top: Object.values(top).sort((a, b) => b.friends - a.friends).slice(0, 15),
    recent: refs.slice(0, 40)
  };
});

// ---------- Admin: UPI dashboard, forms, submissions, report, users ----------
const dayOf = t => istDay(new Date(t).getTime());
function rangeArgs(q) {
  const today = istDay(Date.now());
  let from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : null, to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || '') ? q.to : null;
  if (!from || !to) { const d = Math.min(120, Math.max(1, parseInt(q.days) || 7)); to = today; from = istDay(Date.now() - (d - 1) * 86400000); }
  if (to < from) { const t = from; from = to; to = t; }
  const span = Math.round((new Date(to) - new Date(from)) / 86400000) + 1;
  if (span > 120) from = istDay(new Date(to).getTime() - 119 * 86400000);
  return { from, to, sinceIso: new Date(from + 'T00:00:00+05:30').toISOString(), untilIso: new Date(to + 'T23:59:59.999+05:30').toISOString() };
}
// ---- Referral summary (Cashflix): referrer UPI + offer ke hisaab se leads, conversions, payouts ----
async function refPatchIds(ids, body, extra) {
  let n = 0;
  for (let i = 0; i < ids.length; i += 300) {
    const chunk = ids.slice(i, i + 300);
    const pres = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/upi_payouts?id=in.(${chunk.join(',')})${extra ? '&' + extra : ''}`, {
      method: 'PATCH',
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
      body: JSON.stringify(body)
    });
    const pj = await pres.json().catch(() => null);
    if (!Array.isArray(pj)) throw new Error('Supabase error: ' + JSON.stringify(pj).slice(0, 240));
    n += pj.length;
  }
  return n;
}
async function referBuild(R, offer, q) {
  const [refs, pays] = await Promise.all([
    fetchAll('referrals', `select=referrer_upi,offer_name,status,created_at&created_at=gte.${R.sinceIso}&created_at=lte.${R.untilIso}`, 60000),
    fetchAll('upi_payouts', `select=id,upi_id,click_id,amount,status,created_at,paid_at&kind=eq.refer_ref&created_at=gte.${R.sinceIso}&created_at=lte.${R.untilIso}`, 60000)
  ]);
  // payout ka offer: click_id se upi_clicks se nikalte hain (chunks me)
  const clickIds = [...new Set(pays.map(p => p.click_id).filter(Boolean))];
  const clickOffer = {};
  for (let i = 0; i < clickIds.length; i += 150) {
    const part = clickIds.slice(i, i + 150).map(c => enc(String(c))).join(',');
    const rows = await dbGet('upi_clicks', `select=click_id,offer_name&click_id=in.(${part})`);
    if (Array.isArray(rows)) rows.forEach(r => { clickOffer[r.click_id] = r.offer_name || '—'; });
  }
  const qq = String(q || '').trim().toLowerCase();
  const rowsMap = {};
  const get = (upi, off) => {
    const k = upi + '\u0001' + off;
    return rowsMap[k] || (rowsMap[k] = { upi, offer: off, leads: 0, conversions: 0, payouts: 0, total: 0, paid: 0, pending: 0, pending_count: 0, pay_ids: [], paid_ids: [], items: [] });
  };
  refs.forEach(r => {
    const off = r.offer_name || '—';
    if (offer && off !== offer) return;
    if (qq && !String(r.referrer_upi || '').includes(qq)) return;
    const x = get(r.referrer_upi, off);
    x.leads++;
    if (r.status === 'rewarded') x.conversions++;
  });
  pays.forEach(p => {
    if (p.status === 'cancelled') return;
    const off = clickOffer[p.click_id] || '—';
    if (offer && off !== offer) return;
    if (qq && !String(p.upi_id || '').includes(qq)) return;
    const x = get(p.upi_id, off);
    const amt = Number(p.amount) || 0;
    x.payouts++;
    x.total += amt;
    if (p.status === 'paid') { x.paid += amt; x.paid_ids.push(p.id); }
    else { x.pending += amt; x.pending_count++; x.pay_ids.push(p.id); }
    if (x.items.length < 300) x.items.push({ id: p.id, created_at: p.created_at, amount: r2(amt), status: p.status, paid_at: p.paid_at || null });
  });
  const rows = Object.values(rowsMap).map(x => ({ ...x, total: r2(x.total), paid: r2(x.paid), pending: r2(x.pending) }))
    .sort((a, b) => (b.total - a.total) || (b.leads - a.leads));
  const tot = rows.reduce((a, x) => { a.leads += x.leads; a.conversions += x.conversions; a.payouts += x.payouts; a.total += x.total; a.paid += x.paid; a.pending += x.pending; return a; },
    { leads: 0, conversions: 0, payouts: 0, total: 0, paid: 0, pending: 0 });
  tot.total = r2(tot.total); tot.paid = r2(tot.paid); tot.pending = r2(tot.pending);
  return { rows, totals: tot };
}
adminRoute('get', '/admin/refer/summary', async (req) => {
  const R = rangeArgs(req.query);
  const offer = String(req.query.offer || '').trim();
  const { rows, totals } = await referBuild(R, offer, req.query.q);
  const offers = allOfferList().map(o => o.name).filter(Boolean);
  return {
    from: R.from, to: R.to, offers,
    totals,
    rows: rows.map(({ items, pay_ids, paid_ids, ...x }) => x)
  };
});
adminRoute('get', '/admin/refer/details', async (req) => {
  const R = rangeArgs(req.query);
  const upi = String(req.query.upi || '').trim().toLowerCase();
  const offer = String(req.query.offer || '').trim();
  if (!UPI_RE.test(upi)) throw new Error('UPI galat hai');
  const { rows } = await referBuild(R, offer, upi);
  const row = rows.find(x => x.upi === upi && (!offer || x.offer === offer));
  return { upi, items: row ? row.items : [] };
});
adminRoute('post', '/admin/refer/paygroup', async (req) => {
  const b = req.body || {};
  const upi = String(b.upi || '').trim().toLowerCase();
  const offer = String(b.offer || '').trim();
  const mode = b.mode === 'unpaid' ? 'unpaid' : 'paid';
  if (!UPI_RE.test(upi)) throw new Error('UPI galat hai');
  const R = rangeArgs(b);
  const { rows } = await referBuild(R, offer, upi);
  const mine = rows.filter(x => x.upi === upi && (!offer || x.offer === offer));
  if (mode === 'paid') {
    const ids = [...new Set(mine.flatMap(x => x.pay_ids))];
    if (!ids.length) throw new Error('Is range me koi pending payout nahi hai');
    const n = await refPatchIds(ids, { status: 'paid', paid_at: new Date().toISOString() });
    return { count: n, message: `${n} payout paid mark ho gaye` };
  }
  const ids = [...new Set(mine.flatMap(x => x.paid_ids))];
  if (!ids.length) throw new Error('Is range me koi paid payout nahi hai');
  const n = await refPatchIds(ids, { status: 'pending', paid_at: null, utr: null });
  return { count: n, message: `${n} payout pending wapas ho gaye` };
});

adminRoute('post', '/admin/upi/unpay', async (req) => {
  const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : []).map(x => parseInt(x)).filter(x => x > 0).slice(0, 300);
  if (!ids.length) throw new Error('ids chahiye');
  const n = await refPatchIds(ids, { status: 'pending', paid_at: null, utr: null }, 'status=eq.paid');
  if (!n) throw new Error('Koi paid payout nahi mila');
  return { count: n, message: `${n} payout pending wapas ho gaye` };
});
adminRoute('get', '/admin/upi/home', async (req) => {
  const R = rangeArgs(req.query);
  const [clicks, events, pays, subs] = await Promise.all([
    fetchAll('upi_clicks', `select=click_id,upi_id,offer_name,created_at&created_at=gte.${R.sinceIso}&created_at=lte.${R.untilIso}&order=created_at.asc`, 60000),
    fetchAll('upi_events', `select=offer_name,amount,track_time&track_time=gte.${R.sinceIso}&track_time=lte.${R.untilIso}`, 60000),
    fetchAll('upi_payouts', 'select=id,upi_id,offer_name,event,amount,kind,status,created_at,paid_at&order=id.desc', 20000),
    fetchAll('upi_subs', 'select=id,status,created_at&order=id.desc', 20000)
  ]);
  // Cashflix wallet (legacy) ke clicks/conversions bhi dashboard me
  const [lclicks, lconv] = await Promise.all([
    fetchAll('clicks', `select=click_id,offer_name,created_at&created_at=gte.${R.sinceIso}&created_at=lte.${R.untilIso}&order=created_at.asc`, 60000).catch(() => []),
    fetchAll('conversions', 'select=click_id,event,offer_name,amount,created_at&order=id.desc', 60000).catch(() => [])
  ]);
  const lconvR = lconv.filter(c => c.created_at && dayOf(c.created_at) >= R.from && dayOf(c.created_at) <= R.to);
  const series = {}; { let d = R.from; while (d <= R.to) { series[d] = { d, clicks: 0, conversions: 0, earned: 0, paid: 0 }; d = istDay(new Date(d).getTime() + 86400000); } }
  clicks.forEach(c => { const x = series[dayOf(c.created_at)]; if (x) x.clicks++; });
  events.forEach(e => { const x = series[dayOf(e.track_time)]; if (x) x.conversions++; });
  lclicks.forEach(c => { const x = series[dayOf(c.created_at)]; if (x) x.clicks++; });
  lconvR.forEach(c => { const x = series[dayOf(c.created_at)]; if (x) { x.conversions++; x.earned = r2(x.earned + (Number(c.amount) || 0)); } });
  pays.forEach(p => {
    if (p.status !== 'cancelled') { const x = series[dayOf(p.created_at)]; if (x) x.earned = r2(x.earned + Number(p.amount)); }
    if (p.status === 'paid' && p.paid_at) { const x = series[dayOf(p.paid_at)]; if (x) x.paid = r2(x.paid + Number(p.amount)); }
  });
  const inR = p => { const d = dayOf(p.created_at); return d >= R.from && d <= R.to && p.status !== 'cancelled'; };
  const sum = (arr, f) => r2(arr.filter(f).reduce((a, b) => a + (Number(b.amount) || 0), 0));
  const off = {}; const offUniq = {};
  clicks.forEach(c => {
    const x = (off[c.offer_name] = off[c.offer_name] || { name: c.offer_name, clicks: 0, unique: 0, conversions: 0, earned: 0 }); x.clicks++;
    const u = (offUniq[c.offer_name] = offUniq[c.offer_name] || new Set()); if (c.upi_id) u.add(c.upi_id);
  });
  events.forEach(e => { (off[e.offer_name] = off[e.offer_name] || { name: e.offer_name, clicks: 0, unique: 0, conversions: 0, earned: 0 }).conversions++; });
  pays.filter(p => inR(p) && p.kind !== 'refer_new' && p.kind !== 'refer_ref').forEach(p => { (off[p.offer_name] = off[p.offer_name] || { name: p.offer_name, clicks: 0, unique: 0, conversions: 0, earned: 0 }).earned = r2((off[p.offer_name].earned || 0) + Number(p.amount)); });
  Object.keys(off).forEach(n => { off[n].unique = offUniq[n] ? offUniq[n].size : 0; });
  return {
    from: R.from, to: R.to,
    series: Object.values(series),
    totals: {
      clicks: clicks.length + lclicks.length, conversions: events.length + lconvR.length,
      earned: r2(sum(pays, inR) + lconvR.reduce((a, c) => a + (Number(c.amount) || 0), 0)), offer_earned: sum(pays, p => inR(p) && p.kind === 'offer'), form_earned: sum(pays, p => inR(p) && p.kind === 'form'), refer_earned: sum(pays, p => inR(p) && (p.kind === 'refer_new' || p.kind === 'refer_ref')),
      paid_range: sum(pays, p => p.status === 'paid' && p.paid_at && dayOf(p.paid_at) >= R.from && dayOf(p.paid_at) <= R.to)
    },
    now: {
      to_pay: sum(pays, p => p.status === 'pending' || p.status === 'failed'), to_pay_count: pays.filter(p => p.status === 'pending' || p.status === 'failed').length,
      processing: sum(pays, p => p.status === 'processing'), paid_total: sum(pays, p => p.status === 'paid'), earned_all: sum(pays, p => p.status !== 'cancelled'),
      subs_pending: subs.filter(x => x.status === 'pending').length
    },
    offers: Object.values(off).sort((a, b) => b.earned - a.earned || b.clicks - a.clicks).slice(0, 10),
    recent: pays.slice(0, 8)
  };
});
adminRoute('get', '/admin/upi/offer-stats', async (req) => {
  const days = Math.min(365, Math.max(1, parseInt(req.query.days) || 30));
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const [clicks, events, pays] = await Promise.all([
    fetchAll('upi_clicks', `select=click_id,offer_name&created_at=gte.${since}`, 60000),
    fetchAll('upi_events', `select=click_id,offer_name&track_time=gte.${since}`, 60000),
    fetchAll('upi_payouts', `select=offer_name,amount,kind,status&kind=eq.offer&created_at=gte.${since}`, 60000)
  ]);
  const m = {}; const g = n => (m[n] = m[n] || { name: n, clicks: 0, conversions: 0, payout: 0, rate: 0 });
  clicks.forEach(c => { g(c.offer_name).clicks++; });
  const seen = new Set();
  events.forEach(e => { const k = e.click_id; if (!seen.has(k)) { seen.add(k); g(e.offer_name).conversions++; } });
  pays.forEach(p => { if (p.status !== 'cancelled') g(p.offer_name).payout = r2(g(p.offer_name).payout + Number(p.amount)); });
  Object.values(m).forEach(o => { o.rate = o.clicks ? Math.round(o.conversions / o.clicks * 1000) / 10 : 0; });
  return { offers: Object.values(m) };
});
adminRoute('get', '/admin/upi/report', async (req) => {
  const R = rangeArgs(req.query);
  const type = String(req.query.type || 'all'), st = String(req.query.status || 'all'), offer = String(req.query.offer || '');
  let rows = await fetchAll('upi_payouts', `select=*&created_at=gte.${R.sinceIso}&created_at=lte.${R.untilIso}&order=id.desc`, 20000);
  if (type === 'offer') rows = rows.filter(r => r.kind === 'offer');
  if (type === 'form') rows = rows.filter(r => r.kind === 'form');
  if (type === 'refer') rows = rows.filter(r => r.kind === 'refer_new' || r.kind === 'refer_ref');
  if (['pending', 'processing', 'paid', 'failed', 'cancelled'].includes(st)) rows = rows.filter(r => r.status === st);
  if (offer) rows = rows.filter(r => r.offer_name === offer);
  const by = (keyf) => { const m = {}; rows.forEach(r => { const k = keyf(r); const x = m[k] = m[k] || { k, count: 0, amount: 0, paid: 0, pending: 0 }; x.count++; x.amount = r2(x.amount + Number(r.amount)); if (r.status === 'paid') x.paid = r2(x.paid + Number(r.amount)); else if (r.status !== 'cancelled') x.pending = r2(x.pending + Number(r.amount)); }); return Object.values(m); };
  const live = rows.filter(r => r.status !== 'cancelled');
  return {
    from: R.from, to: R.to,
    totals: { count: live.length, amount: r2(live.reduce((a, b) => a + Number(b.amount), 0)), paid: r2(live.filter(r => r.status === 'paid').reduce((a, b) => a + Number(b.amount), 0)), pending: r2(live.filter(r => r.status !== 'paid').reduce((a, b) => a + Number(b.amount), 0)) },
    by_kind: by(r => r.kind), by_day: by(r => dayOf(r.created_at)).sort((a, b) => a.k < b.k ? 1 : -1), by_offer: by(r => r.offer_name).sort((a, b) => b.amount - a.amount),
    rows: rows.slice(0, 500).map(r => ({ id: r.id, upi: r.upi_id, offer: r.offer_name, event: r.event, kind: r.kind, amount: Number(r.amount), status: r.status, utr: r.utr || '', created_at: r.created_at, paid_at: r.paid_at || '' })),
    truncated: rows.length > 500, all_count: rows.length
  };
});
// ---------- Reports page: Click Report / Conversion Report row-level data ----------
adminRoute('get', '/admin/upi/clicklog', async (req) => {
  const R = rangeArgs(req.query);
  const offerFilter = String(req.query.offer || '').trim();
  const type = String(req.query.type || '').trim(); // '' | 'click' | 'lead'
  let clicks = await fetchAll('upi_clicks', `select=click_id,upi_id,offer_name,ref_code,created_at&created_at=gte.${R.sinceIso}&created_at=lte.${R.untilIso}&order=created_at.desc`, 20000);
  if (offerFilter) clicks = clicks.filter(c => c.offer_name === offerFilter);
  clicks = clicks.slice(0, 500);
  const ids = [...new Set(clicks.map(c => c.click_id).filter(Boolean))];
  const inList = ids.length ? `in.(${ids.map(enc).join(',')})` : null;
  const [events, pays] = await Promise.all([
    inList ? fetchAll('upi_events', `select=click_id,event,amount,track_time&click_id=${inList}`, 20000) : [],
    inList ? fetchAll('upi_payouts', `select=click_id,upi_id,amount,kind,status&click_id=${inList}&kind=in.(offer,form,refer_ref)`, 20000) : []
  ]);
  const evByClick = {}; events.forEach(e => { (evByClick[e.click_id] = evByClick[e.click_id] || []).push(e); });
  const payByClick = {}; pays.forEach(p => { (payByClick[p.click_id] = payByClick[p.click_id] || []).push(p); });
  // "used" = how many times this upi_id/account shows up among the fetched clicks
  const usedCount = {}; clicks.forEach(c => { usedCount[c.upi_id] = (usedCount[c.upi_id] || 0) + 1; });
  // referrer lookup via ref_code -> upi_users
  const codes = [...new Set(clicks.map(c => c.ref_code).filter(Boolean))];
  const refUsers = codes.length ? await fetchAll('upi_users', `select=upi_id,code&code=in.(${codes.map(enc).join(',')})`, 5000) : [];
  const byCode = {}; refUsers.forEach(u => { byCode[u.code] = u.upi_id; });
  const splitAcc = (upi) => {
    const s = String(upi || ''); const at = s.indexOf('@');
    if (at < 0) return { user: s };
    const left = s.slice(0, at), right = s.slice(at + 1);
    if (right === 'wallet') return { user: left }; // wallet: left part is the phone number
    if (/^[a-z]{4}0/i.test(right) && /^\d+$/.test(left)) return { bank: { ac: left, ifsc: right.toUpperCase() } }; // bank: acc@ifsc
    return { user: s }; // plain UPI id
  };
  let rows = clicks.map(c => {
    const evs = (evByClick[c.click_id] || []).slice().sort((a, b) => new Date(a.track_time) - new Date(b.track_time));
    const ps = payByClick[c.click_id] || [];
    const ua = r2(ps.filter(p => p.kind !== 'refer_ref' && p.status !== 'cancelled').reduce((a, b) => a + Number(b.amount || 0), 0));
    const ra = r2(ps.filter(p => p.kind === 'refer_ref' && p.status !== 'cancelled').reduce((a, b) => a + Number(b.amount || 0), 0));
    const refUpi = c.ref_code ? (byCode[c.ref_code] || null) : null;
    const acc = splitAcc(c.upi_id);
    return {
      upi: acc.user || null, bank: acc.bank || null,
      offer: c.offer_name, cid: c.click_id,
      ev: evs.length ? evs[0].event : '-', evAll: evs.map(e => e.event).join(', '),
      ua, ra, refer: refUpi, contact: refUpi ? (String(refUpi).split('@')[0] || '') : null,
      used: usedCount[c.upi_id] || 1, time: c.created_at,
      status: evs.length ? 'lead' : 'click',
      events: evs.map(e => {
        const p = ps.find(x => x.kind !== 'refer_ref'); // best-effort single payout match for note
        return { t: e.event, id: e.event, d: e.track_time, ua: ua, ra: ra, note: ua > 0 ? ('Payout: ' + (p ? p.status : 'pending')) : 'No payout (amount 0)' };
      })
    };
  });
  if (type === 'click' || type === 'lead') rows = rows.filter(r => r.status === type);
  // per-offer performance summary (within same range/filters, ignoring type)
  const perfMap = {};
  clicks.forEach(c => { const x = (perfMap[c.offer_name] = perfMap[c.offer_name] || { name: c.offer_name, clicks: 0, uniqueSet: new Set(), conv: 0, rev: 0 }); x.clicks++; x.uniqueSet.add(c.upi_id); });
  rows.forEach(r => { if (perfMap[r.offer]) { if (r.status === 'lead') perfMap[r.offer].conv++; perfMap[r.offer].rev = r2(perfMap[r.offer].rev + r.ua); } });
  const performance = Object.values(perfMap).map(p => ({ name: p.name, clicks: p.clicks, unique: p.uniqueSet.size, conv: p.conv, cr: p.clicks ? (p.conv / p.clicks * 100).toFixed(2) + '%' : '0%', rev: p.rev }));
  return { rows, performance, total: rows.length };
});
adminRoute('get', '/admin/upi/users', async (req) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const [users, pays, clicks, refs] = await Promise.all([
    fetchAll('upi_users', 'select=upi_id,code,created_at&order=created_at.desc', 20000),
    fetchAll('upi_payouts', 'select=upi_id,amount,status,kind', 30000),
    fetchAll('upi_clicks', 'select=upi_id', 60000),
    fetchAll('referrals', 'select=referrer_upi,status', 20000)
  ]);
  const m = {};
  users.forEach(u => { m[u.upi_id] = { upi: u.upi_id, code: u.code, joined: u.created_at, clicks: 0, earned: 0, paid: 0, pending: 0, friends: 0 }; });
  clicks.forEach(c => { if (m[c.upi_id]) m[c.upi_id].clicks++; });
  pays.forEach(p => { const x = m[p.upi_id]; if (!x || p.status === 'cancelled') return; x.earned = r2(x.earned + Number(p.amount)); if (p.status === 'paid') x.paid = r2(x.paid + Number(p.amount)); else x.pending = r2(x.pending + Number(p.amount)); });
  refs.forEach(r => { if (m[r.referrer_upi]) m[r.referrer_upi].friends++; });
  let list = Object.values(m);
  if (q) list = list.filter(u => u.upi.includes(q) || u.code.toLowerCase() === q);
  list.sort((a, b) => b.earned - a.earned || (a.joined < b.joined ? 1 : -1));
  return { total: list.length, users: list.slice(0, 100) };
});
adminRoute('get', '/admin/upi/lookup', async (req) => {
  const upi = String(req.query.upi || '').trim().toLowerCase();
  const offer = String(req.query.offer || '').trim();
  if (!upi) return { ok: false, error: 'Enter a UPI ID' };
  const eu = encodeURIComponent(upi), eo = encodeURIComponent(offer);
  const offerFilter = offer ? `&offer_name=eq.${eo}` : '';
  const [clicks, pays, user] = await Promise.all([
    fetchAll('upi_clicks', `upi_id=eq.${eu}${offerFilter}&select=click_id,offer_name,created_at&order=created_at.desc`, 10000),
    fetchAll('upi_payouts', `upi_id=eq.${eu}${offerFilter}&select=offer_name,event,amount,kind,status,created_at&order=created_at.desc`, 10000),
    dbGet('upi_users', `upi_id=eq.${eu}&select=upi_id,code,refer_new,created_at&limit=1`)
  ]);
  const clickIds = clicks.map(c => c.click_id);
  let events = [];
  for (let i = 0; i < clickIds.length; i += 200) {
    const chunk = clickIds.slice(i, i + 200);
    if (!chunk.length) continue;
    const ev = await fetchAll('upi_events', `click_id=in.(${chunk.map(encodeURIComponent).join(',')})&select=click_id,event,offer_name,track_time`, 10000);
    events = events.concat(ev);
  }
  const byOffer = {};
  const g = n => (byOffer[n] = byOffer[n] || { offer: n, clicks: 0, events: {}, paid: 0, pending: 0, processing: 0, failed: 0, cancelled: 0, referred_by: 0 });
  clicks.forEach(c => { g(c.offer_name).clicks++; });
  events.forEach(e => { const o = g(e.offer_name); const k = String(e.event || '').toLowerCase(); o.events[k] = (o.events[k] || 0) + 1; });
  pays.forEach(p => {
    const o = g(p.offer_name); const amt = Number(p.amount) || 0;
    if (p.status === 'paid') o.paid = r2(o.paid + amt);
    else if (p.status === 'processing') o.processing = r2(o.processing + amt);
    else if (p.status === 'cancelled') o.cancelled = r2(o.cancelled + amt);
    else o.pending = r2(o.pending + amt);
  });
  const refRow = await dbGet('referrals', `referred_upi=eq.${eu}&select=referrer_upi,status&limit=1`);
  const referredBy = (Array.isArray(refRow) && refRow[0]) ? refRow[0].referrer_upi : null;
  const list = Object.values(byOffer).sort((a, b) => b.clicks - a.clicks);
  const totals = { clicks: clicks.length, paid: r2(list.reduce((s, o) => s + o.paid, 0)), pending: r2(list.reduce((s, o) => s + o.pending + o.processing, 0)) };
  return { ok: true, found: !!(Array.isArray(user) && user[0]), user: (Array.isArray(user) && user[0]) || { upi_id: upi }, referred_by: referredBy, offers: list, totals };
});
adminRoute('get', '/admin/upi/forms', async () => {
  const forms = await fetchAll('upi_forms', 'select=*&order=id.desc', 500);
  const subs = await fetchAll('upi_subs', 'select=form_id,status', 30000);
  return { forms: forms.map(f => { const c = { pending: 0, approved: 0, rejected: 0 }; subs.filter(x => x.form_id === f.id).forEach(x => { if (c[x.status] != null) c[x.status]++; }); return Object.assign({}, f, c); }) };
});
adminRoute('get', '/admin/upi/form', async (req) => {
  const r = await dbGet('upi_forms', `id=eq.${parseInt(req.query.id) || 0}&select=*&limit=1`);
  if (!Array.isArray(r) || !r[0]) throw new Error('Form nahi mila');
  return { form: r[0] };
});
// EarnMudra builder ke rich field-types (name/phone/email/upi/account/ifsc/text/textarea/number/date/url/select/file)
// ko humare existing, live-tested public form pipeline (/upi/form, /upi/form/submit) ke simple type-set
// (short/long/radio/select/upload/demo/info) me map karta hai — taaki woh pipeline bilkul na chhuna pade.
function mapEmFields(arr) {
  if (!Array.isArray(arr)) return [];
  const TYPE_MAP = { name: 'short', phone: 'short', email: 'short', upi: 'short', account: 'short', ifsc: 'short', text: 'short', textarea: 'long', number: 'short', date: 'short', url: 'short', select: 'select', file: 'upload' };
  return arr.slice(0, 25).map((x, i) => {
    const t = TYPE_MAP[x && x.type] || 'short';
    const o = { id: String((x && (x.key || x.uid)) || ('q' + (i + 1))).replace(/[^a-z0-9]/gi, '').slice(0, 12) || ('q' + (i + 1)), type: t, label: String((x && x.label) || '').trim().slice(0, 150), required: !!(x && x.required) };
    if (t === 'select') o.options = String((x && x.options) || '').split('\n').map(s => s.trim()).filter(Boolean).slice(0, 12);
    if (t === 'upload') o.max = Math.min(4, Math.max(1, parseInt(x && x.max_files) || 1));
    return o;
  });
}
adminRoute('post', '/admin/upi/form/save', async (req) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 60);
  if (!title) throw new Error('Form title is required');
  const slugBase = String(b.slug || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-+|-+$)/g, '') || title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-+|-+$)/g, '');
  const slug = slugBase.slice(0, 80);
  const offerName = String(b.offer_name || '').trim().slice(0, 60) || null;
  const row = {
    title, offer_name: offerName,
    instructions: String(b.description || b.instructions || '').slice(0, 1500),
    amount: Math.max(0, r2(parseFloat(b.amount) || (offerName ? offerPayout(offerName) : 0) || 0)),
    active: b.status !== undefined ? String(b.status) === 'active' : b.active !== false
  };
  const id = parseInt(b.id);
  const fields = cleanFields(b.fields && b.fields.length && b.fields[0] && b.fields[0].uid !== undefined ? mapEmFields(b.fields) : b.fields);
  if (!fields.length) throw new Error('Add at least one question');
  const extraCols = {
    slug,
    one_per_user: String(b.one_per_user || 'yes') === 'yes',
    unique_field: String(b.unique_field || '').slice(0, 20),
    max_submissions: Math.max(0, parseInt(b.max_submissions) || 0),
    ip_limit: Math.max(0, parseInt(b.ip_limit) || 0),
    expires_at: b.expires_at ? new Date(b.expires_at).toISOString() : null,
    tg_notify: String(b.tg_notify || 'yes') === 'yes',
    tg_files: String(b.tg_files || 'yes') === 'yes',
    button_text: String(b.button_text || '').trim().slice(0, 60),
    success_msg: String(b.success_msg || '').trim().slice(0, 250),
    theme: String(b.theme || '1').slice(0, 5)
  };
  const withExtra = Object.assign({}, row, { fields, tg_send: extraCols.tg_notify }, extraCols);
  const withTg = Object.assign({}, row, { fields, tg_send: extraCols.tg_notify });
  const withF = Object.assign({}, row, { fields });
  const sqlErr = 'Run Setup SQL (Settings tab): alter table upi_forms add column if not exists fields jsonb, add column if not exists slug text, add column if not exists one_per_user boolean default true, add column if not exists unique_field text, add column if not exists max_submissions integer default 0, add column if not exists ip_limit integer default 0, add column if not exists expires_at timestamptz, add column if not exists tg_notify boolean default true, add column if not exists tg_files boolean default true, add column if not exists button_text text, add column if not exists success_msg text, add column if not exists theme text default \'1\';';
  if (id > 0) {
    let r = await dbPatchReturn('upi_forms', `id=eq.${id}`, withExtra);
    if (!r.length) r = await dbPatchReturn('upi_forms', `id=eq.${id}`, withTg);
    if (!r.length) r = await dbPatchReturn('upi_forms', `id=eq.${id}`, withF);
    if (!r.length) throw new Error(sqlErr);
    return { id, message: 'Form saved' };
  }
  let created = await dbInsertReturn('upi_forms', withExtra);
  if (!(created && created.id)) created = await dbInsertReturn('upi_forms', withTg);
  if (!(created && created.id)) created = await dbInsertReturn('upi_forms', withF);
  const nid = created && created.id;
  if (!nid) throw new Error(sqlErr);
  return { id: nid, message: 'Form created' };
});
adminRoute('post', '/admin/upi/form/status', async (req) => {
  const id = parseInt((req.body || {}).id);
  if (!(id > 0)) throw new Error('Galat id');
  const r = await dbGet('upi_forms', `id=eq.${id}&select=active&limit=1`);
  const cur = Array.isArray(r) && r[0] ? r[0].active !== false : true;
  await dbPatch('upi_forms', `id=eq.${id}`, { active: !cur });
  return { message: 'ok', active: !cur };
});
adminRoute('post', '/admin/upi/form/delete', async (req) => {
  const id = parseInt((req.body || {}).id);
  if (!(id > 0)) throw new Error('Galat id');
  await dbDelete('upi_forms', `id=eq.${id}`);
  return { message: 'Form delete ho gaya' };
});
adminRoute('get', '/admin/upi/subs', async (req) => {
  const st = String(req.query.status || 'pending'), fid = parseInt(req.query.form_id) || 0;
  const q = String(req.query.q || '').trim().toLowerCase().replace(/[^a-z0-9._@-]/g, '');
  const off = Math.max(0, parseInt(req.query.offset) || 0);
  let f = 'select=id,form_id,offer_name,upi_id,extra,note,amount,status,reject_reason,created_at,reviewed_at&order=id.desc&limit=30&offset=' + off;
  if (['pending', 'approved', 'rejected'].includes(st)) f += '&status=eq.' + st;
  if (fid) f += '&form_id=eq.' + fid;
  if (q) f += '&upi_id=ilike.*' + enc(q) + '*';
  const rows = await dbGet('upi_subs', f);
  if (!Array.isArray(rows)) throw new Error('upi_subs table nahi mili. Setup SQL chalao.');
  return { rows, has_more: rows.length === 30 };
});
adminRoute('get', '/admin/upi/sub', async (req) => {
  const r = await dbGet('upi_subs', `id=eq.${parseInt(req.query.id) || 0}&select=*&limit=1`);
  if (!Array.isArray(r) || !r[0]) throw new Error('Submission nahi mili');
  return { sub: r[0] };
});
adminRoute('post', '/admin/upi/sub/review', async (req) => {
  const b = req.body || {}, id = parseInt(b.id);
  if (!(id > 0)) throw new Error('Galat id');
  if (b.action === 'reject') {
    const r = await dbPatchReturn('upi_subs', `id=eq.${id}&status=eq.pending`, { status: 'rejected', reject_reason: String(b.reason || '').slice(0, 200), reviewed_at: new Date().toISOString() });
    if (!r.length) throw new Error('Pehle hi review ho chuka hai');
    return { message: 'Reject ho gaya' };
  }
  if (b.action !== 'approve') throw new Error('Galat action');
  const amt = r2(parseFloat(b.amount));
  if (!(amt >= 0)) throw new Error('Amount galat');
  const r = await dbPatchReturn('upi_subs', `id=eq.${id}&status=eq.pending`, { status: 'approved', amount: amt, reviewed_at: new Date().toISOString() });
  if (!r.length) throw new Error('Pehle hi review ho chuka hai');
  const sub = r[0], cid = 'form' + sub.id;
  if (amt > 0) await dbPostOk('upi_payouts', { upi_id: sub.upi_id, click_id: cid, offer_name: sub.offer_name, event: 'form approved', amount: amt, kind: 'form', status: 'pending' });
  await dbPostOk('upi_events', { click_id: cid, upi_id: sub.upi_id, offer_name: sub.offer_name, event: 'form approved', amount: amt });
  const note = amt > 0 ? await upiReferTrigger(sub.upi_id, cid) : '';
  return { message: `Approve ho gaya. ₹${fmtAmt(amt)} UPI payments me chala gaya.${note ? ' Refer bonus bhi laga.' : ''}` };
});

loadOffers(); loadSettings(); loadExtraSettings();
// Reviewed (approved/rejected) form screenshots 5 din baad delete; UPI/amount/status bache rehte hain
const SHOT_KEEP_DAYS = 5;
async function cleanOldShots() {
  try {
    const cutoff = new Date(Date.now() - SHOT_KEEP_DAYS * 86400000).toISOString();
    await dbPatch('upi_subs', `status=in.(approved,rejected)&reviewed_at=lt.${encodeURIComponent(cutoff)}&shot=not.is.null`, { shot: null });
  } catch (e) { console.error('SHOT CLEANUP', e.message); }
}
setTimeout(cleanOldShots, 30000);
setInterval(cleanOldShots, 6 * 3600000);
setInterval(loadOffers, 60000);
setInterval(loadSettings, 120000);
// ================= END ADMIN PANEL =================

app.get('/', (req, res) => res.send('TrackFlix Wallet Bot Running! ✅'));

// ================= PUBLISHER PANEL (publisher_panel.html) =================
const PUB_KEY = crypto.createHash('sha256').update('cfpub|' + (process.env.PUB_SECRET || ADMIN_TOKEN_KEY)).digest();
const PUB_PB_SECRET = process.env.PUB_POSTBACK_SECRET || '';
const PUB_LINK = (process.env.PUB_LINK_BASE || 'https://cash-flix-dytv.onrender.com').replace(/\/$/, '') + '/pg/';
const pIst = t => { const d = Date.parse(t); return isNaN(d) ? '' : new Date(d + 19800000).toISOString().slice(0, 10); };
const pTime = t => { const d = Date.parse(t); return isNaN(d) ? '' : new Date(d + 19800000).toISOString().slice(0, 19).replace('T', ' '); };
const pMoney = n => r2((Number(n) || 0));
function pubSign(id) { const body = id + '.' + (Date.now() + 30 * 86400000); return body + '.' + crypto.createHmac('sha256', PUB_KEY).update(body).digest('hex'); }
function pubVerify(tok) {
  const p = String(tok || '').split('.'); if (p.length !== 3) return null;
  const good = crypto.createHmac('sha256', PUB_KEY).update(p[0] + '.' + p[1]).digest('hex');
  if (p[2].length !== good.length || !crypto.timingSafeEqual(Buffer.from(p[2]), Buffer.from(good))) return null;
  return Date.now() > Number(p[1]) ? null : p[0];
}
function pubHash(pw, salt) { salt = salt || crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(String(pw), salt, 32).toString('hex'); }
function pubCheck(pw, stored) {
  const s = String(stored || ''); const want = pubHash(pw, s.split(':')[0]);
  return want.length === s.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(s));
}
async function pubTable(table, filter) {
  const r = await dbGet(table, filter);
  if (!Array.isArray(r)) throw new Error('Table ' + table + ' nahi mili. Publisher SQL chalao.');
  return r;
}
async function pubAuth(req) {
  const id = pubVerify(req.headers['x-pub-token']);
  if (!id) throw new Error('Login karein');
  const rows = await pubTable('publishers', `id=eq.${enc(id)}&select=*`);
  if (!rows[0]) throw new Error('Login karein');
  if (rows[0].blocked) throw new Error('Account band hai, support se baat karein');
  return rows[0];
}
function pubRoute(method, path, handler) {
  app[method](path, async (req, res) => {
    try {
      if (!rateLimit('pub:' + reqIp(req), 120, 60000)) return res.status(429).json({ ok: false, error: 'Too many requests' });
      const out = await handler(req, res);
      if (!res.headersSent) res.json(Object.assign({ ok: true }, out || {}));
    } catch (e) { if (!res.headersSent) res.status(400).json({ ok: false, error: e.message || 'Server error' }); }
  });
}
function pubOffers() {
  return allOfferList().map(o => {
    const cfg = o.cfg || {};
    const evs = (Array.isArray(cfg.events) ? cfg.events : []).filter(e => e.balance !== false)
      .map(e => { const n = e.name || e.label || 'Event'; return [n, n, 'CPA', Number(e.amount) || 0]; });
    return { id: o.key, title: o.name, cat: cfg.category || 'Offer', type: 'CPA', pay: offerPayout(o.name) || 0,
      ico: String(o.name || '?').charAt(0).toUpperCase(), terms: cfg.terms || '', ev: evs, ins: cfg.instructions || '' };
  });
}
async function pubCampsOf(pubId) {
  const rows = await pubTable('pub_campaigns', `pub_id=eq.${enc(pubId)}&select=*&order=created_at.asc`);
  return rows.map(c => ({ id: c.id, title: c.title, offer: c.offer_name, en: !!c.en,
    ev: (Array.isArray(c.rates) ? c.rates : []).map(x => ({ n: x.n, max: Number(x.max) || 0, p1: Number(x.p1) || 0, p2: Number(x.p2) || 0 })) }));
}
const pubClickId = () => 'PL' + crypto.randomBytes(6).toString('hex').toUpperCase();
const pubSubs = req => ({ sub1: String(req.query.sub1 || '').slice(0, 100), sub2: String(req.query.sub2 || '').slice(0, 100) });

// ---- auth ----
pubRoute('post', '/pub/signup', async (req) => {
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Email sahi nahi hai');
  if (pw.length < 6) throw new Error('Password kam se kam 6 character ka ho');
  const ex = await pubTable('publishers', `email=eq.${enc(email)}&select=id`);
  if (ex[0]) throw new Error('Ye email pehle se registered hai');
  const id = 'PUB-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const ok = await dbPostOk('publishers', { id, name: String(b.name || 'Publisher').trim().slice(0, 60) || 'Publisher', email, pass_hash: pubHash(pw), balance: 0, postback: '' });
  if (!ok) throw new Error('Account nahi bana, dobara try karein');
  return { token: pubSign(id) };
});
pubRoute('post', '/pub/login', async (req) => {
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  const r = (await pubTable('publishers', `email=eq.${enc(email)}&select=id,pass_hash,blocked`))[0];
  if (!r || !pubCheck(String(b.password || ''), r.pass_hash)) throw new Error('Email ya password galat hai');
  if (r.blocked) throw new Error('Account band hai, support se baat karein');
  return { token: pubSign(r.id) };
});

// ---- panel data ----
pubRoute('get', '/pub/load', async (req) => {
  const me = await pubAuth(req);
  const [camps, leads, pays, tks] = await Promise.all([
    pubCampsOf(me.id),
    pubTable('pub_leads', `pub_id=eq.${enc(me.id)}&select=*&order=created_at.desc&limit=5000`),
    pubTable('pub_payouts', `pub_id=eq.${enc(me.id)}&select=*&order=created_at.desc&limit=200`),
    pubTable('pub_tickets', `pub_id=eq.${enc(me.id)}&select=*&order=created_at.desc&limit=100`)
  ]);
  const today = pIst(new Date().toISOString()), yest = pIst(new Date(Date.now() - 86400000).toISOString());
  const conv = leads.filter(l => l.status === 'approved');
  const pend = leads.filter(l => l.status !== 'approved');
  const amt = l => pMoney((Number(l.p1) || 0) + (Number(l.p2) || 0));
  const onDay = (arr, f, d) => arr.filter(x => pIst(x[f]) === d);
  const stats = {
    rev: [pMoney(onDay(conv, 'converted_at', today).reduce((a, l) => a + amt(l), 0)), pMoney(onDay(conv, 'converted_at', yest).reduce((a, l) => a + amt(l), 0)), pMoney(conv.reduce((a, l) => a + amt(l), 0))],
    pend: 0,
    conv: [onDay(conv, 'converted_at', today).length, onDay(conv, 'converted_at', yest).length, conv.length],
    clicks: [onDay(leads, 'created_at', today).length, onDay(leads, 'created_at', yest).length, leads.length],
    pl: pend.length
  };
  const payRows = pays.map(p => ({ d: pTime(p.created_at).slice(0, 10), a: pMoney(p.amount), m: String(p.method || '').toUpperCase(), st: p.status }));
  const tx = conv.map(l => ({ n: l.offer_name + ' · ' + (l.event || ''), d: pTime(l.converted_at), a: amt(l) }))
    .concat(pays.map(p => ({ n: 'Payout ' + String(p.method || '').toUpperCase(), d: pTime(p.created_at), a: -pMoney(p.amount) })))
    .sort((x, y) => String(y.d).localeCompare(String(x.d)));
  return {
    me: { id: me.id, name: me.name, email: me.email, balance: pMoney(me.balance) },
    db: {
      stats, offers: pubOffers(), camps,
      leads: leads.map(l => ({ t: pTime(l.created_at), click: l.click_id, offer: l.offer_name, ev: l.event || '–', st: l.status === 'approved' ? 'approved' : 'pending',
        p1: Number(l.p1) || 0, p2: Number(l.p2) || 0, ip: l.ip || '', s1: l.sub1 || '', s2: l.sub2 || '', src: l.src || 'Direct Link' })),
      pay: payRows, tx, tk: tks.map(t => ({ id: t.id, msg: t.msg, reply: t.reply || '' })),
      alerts: [], postback: me.postback || '', base: PUB_LINK
    }
  };
});

// ---- settings ----
pubRoute('post', '/pub/postback', async (req) => {
  const me = await pubAuth(req);
  const pb = String((req.body || {}).postback || '').trim().slice(0, 500);
  if (pb && !/^https:\/\//.test(pb)) throw new Error('Postback https:// se shuru hona chahiye');
  await dbPatchReturn('publishers', `id=eq.${enc(me.id)}`, { postback: pb });
  return {};
});
pubRoute('post', '/pub/password', async (req) => {
  const me = await pubAuth(req); const b = req.body || {};
  if (!pubCheck(String(b.old || ''), me.pass_hash)) throw new Error('Purana password galat hai');
  if (String(b.new || '').length < 6) throw new Error('Naya password kam se kam 6 ka ho');
  await dbPatchReturn('publishers', `id=eq.${enc(me.id)}`, { pass_hash: pubHash(String(b.new)) });
  return {};
});
pubRoute('post', '/pub/ticket', async (req) => {
  const me = await pubAuth(req);
  const msg = String((req.body || {}).msg || '').trim().slice(0, 1000);
  if (!msg) throw new Error('Message likhein');
  await dbPostOk('pub_tickets', { pub_id: me.id, msg, reply: '' });
  return {};
});

// ---- smart links (campaigns) ----
pubRoute('post', '/pub/campaign', async (req) => {
  const me = await pubAuth(req); const b = req.body || {};
  const off = allOfferList().find(o => o.name === String(b.offer || ''));
  if (!off) throw new Error('Offer chuniye');
  const en = b.en === true;
  const cfgEv = off.cfg && Array.isArray(off.cfg.events) ? off.cfg.events : [];
  const rates = (Array.isArray(b.ev) ? b.ev : []).map(e => {
    const ce = cfgEv.find(x => (x.name || x.label) === e.n);
    const max = ce ? (Number(ce.amount) || 0) : (Number(e.max) || 0);
    const p1 = Math.max(0, r2(e.p1)), p2 = en ? Math.max(0, r2(e.p2)) : 0;
    if (p1 + p2 > max) throw new Error('P1 + P2 max pay se zyada hai (' + e.n + ')');
    return { n: String(e.n), max, p1, p2 };
  });
  if (!rates.length) throw new Error('Event ke rates bharein');
  const row = { pub_id: me.id, title: String(b.title || 'Campaign').trim().slice(0, 80) || 'Campaign', offer_name: off.name, rates, en };
  if (b.id) {
    const r = await dbPatchReturn('pub_campaigns', `id=eq.${enc(String(b.id))}&pub_id=eq.${enc(me.id)}`, row);
    if (!r.length) throw new Error('Campaign nahi mila');
  } else {
    row.id = 'CMP' + crypto.randomBytes(4).toString('hex').toUpperCase();
    if (!(await dbPostOk('pub_campaigns', row))) throw new Error('Campaign save nahi hua');
  }
  return { camps: await pubCampsOf(me.id) };
});
pubRoute('delete', '/pub/campaign/:id', async (req) => {
  const me = await pubAuth(req);
  await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/pub_campaigns?id=eq.${enc(req.params.id)}&pub_id=eq.${enc(me.id)}`, {
    method: 'DELETE', headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
  });
  return { camps: await pubCampsOf(me.id) };
});
pubRoute('get', '/pub/link', async (req) => {
  const me = await pubAuth(req);
  const off = allOfferList().find(o => o.key === String(req.query.offer || ''));
  if (!off) throw new Error('Offer nahi mila');
  return { url: PUB_LINK + 'o/' + off.key + '?pub=' + me.id };
});

// tracking hits: campaign (worker = P1) aur refer (P2)
async function pubCampHit(req, res, kind) {
  try {
    const c = (await pubTable('pub_campaigns', `id=eq.${enc(req.params.cid)}&select=*`))[0];
    if (!c) return res.status(404).send('Link galat hai');
    const off = allOfferList().find(o => o.name === c.offer_name);
    if (!off) return res.status(404).send('Offer band hai');
    const click_id = pubClickId();
    await dbPostOk('pub_leads', Object.assign({ pub_id: c.pub_id, campaign_id: c.id, kind, click_id, offer_name: c.offer_name, status: 'pending', p1: 0, p2: 0, ip: reqIp(req), src: 'Smart Campaign' }, pubSubs(req)));
    res.redirect(buildAffUrl(off, click_id));
  } catch (e) { res.status(500).send('Error'); }
}
app.get('/pg/campaign/:cid', (req, res) => pubCampHit(req, res, 'worker'));
app.get('/pg/refer/:cid', (req, res) => pubCampHit(req, res, 'refer'));
app.get('/pg/o/:key', async (req, res) => {
  try {
    const pr = (await pubTable('publishers', `id=eq.${enc(String(req.query.pub || ''))}&select=id`))[0];
    if (!pr) return res.status(404).send('Link galat hai');
    const off = allOfferList().find(o => o.key === req.params.key);
    if (!off) return res.status(404).send('Offer band hai');
    const click_id = pubClickId();
    await dbPostOk('pub_leads', Object.assign({ pub_id: pr.id, campaign_id: null, kind: 'direct', click_id, offer_name: off.name, status: 'pending', p1: 0, p2: 0, ip: reqIp(req), src: 'Direct Link' }, pubSubs(req)));
    res.redirect(buildAffUrl(off, click_id));
  } catch (e) { res.status(500).send('Error'); }
});

// advertiser S2S postback: /pg/conv?secret=...&click_id=...&event=...
app.get('/pg/conv', async (req, res) => {
  try {
    if (!PUB_PB_SECRET || String(req.query.secret || '') !== PUB_PB_SECRET) return res.status(403).send('forbidden');
    const cid = String(req.query.click_id || ''), ev = String(req.query.event || '').slice(0, 60);
    const L = (await pubTable('pub_leads', `click_id=eq.${enc(cid)}&select=*`))[0];
    if (!L) return res.status(404).send('click not found');
    if (L.status === 'approved') return res.send('duplicate');
    let p1 = 0, p2 = 0;
    if (L.campaign_id) {
      const c = (await pubTable('pub_campaigns', `id=eq.${enc(L.campaign_id)}&select=*`))[0];
      const rates = c && Array.isArray(c.rates) ? c.rates : [];
      const r = rates.find(x => x.n === ev) || rates[0] || {};
      if (L.kind === 'refer') p2 = Number(r.p2) || 0; else p1 = Number(r.p1) || 0;
    } else {
      p1 = offerPayout(L.offer_name) || 0;
    }
    const credit = pMoney(p1 + p2);
    const upd = await dbPatchReturn('pub_leads', `click_id=eq.${enc(cid)}&status=eq.pending`, { status: 'approved', event: ev, p1, p2, converted_at: new Date().toISOString() });
    if (!upd.length) return res.send('duplicate');
    let pbUrl = '';
    for (let k = 0; k < 3 && credit > 0; k++) {
      const cur = (await pubTable('publishers', `id=eq.${enc(L.pub_id)}&select=id,balance,postback`))[0];
      if (!cur) break;
      const ok = await dbPatchReturn('publishers', `id=eq.${enc(cur.id)}&balance=eq.${enc(String(cur.balance))}`, { balance: pMoney((Number(cur.balance) || 0) + credit) });
      if (ok.length) { pbUrl = cur.postback || ''; break; }
    }
    if (pbUrl) {
      const u = pbUrl.split('{click_id}').join(encodeURIComponent(cid)).split('{event_id}').join(encodeURIComponent(ev))
        .split('{payout}').join(String(credit)).split('{ip}').join(encodeURIComponent(L.ip || ''))
        .split('{sub1}').join(encodeURIComponent(L.sub1 || '')).split('{sub2}').join(encodeURIComponent(L.sub2 || ''));
      fetchWithTimeout(u).catch(() => {});
    }
    res.send('ok');
  } catch (e) { console.error('PUB CONV ERROR', e.message); res.status(500).send('error'); }
});

// ---- withdraw ----
pubRoute('post', '/pub/withdraw', async (req) => {
  const me = await pubAuth(req); const b = req.body || {};
  const amt = pMoney(b.amount), bal = Number(me.balance) || 0;
  if (!(amt >= 100)) throw new Error('Minimum withdrawal ₹100');
  if (amt > bal) throw new Error('Amount balance se zyada hai');
  const method = b.method === 'bank' ? 'bank' : 'upi';
  const detail = method === 'bank'
    ? { holder: String(b.holder || '').slice(0, 80), acc: String(b.acc || '').slice(0, 30), ifsc: String(b.ifsc || '').slice(0, 20) }
    : { name: String(b.name || '').slice(0, 80), upi: String(b.upi || '').trim().toLowerCase().slice(0, 80) };
  if (method === 'upi' && !UPI_RE.test(detail.upi)) throw new Error('UPI ID sahi nahi hai');
  const ok = await dbPatchReturn('publishers', `id=eq.${enc(me.id)}&balance=eq.${enc(String(me.balance))}`, { balance: pMoney(bal - amt) });
  if (!ok.length) throw new Error('Balance abhi update hua hai, dobara try karein');
  await dbPostOk('pub_payouts', { pub_id: me.id, amount: amt, method, detail, status: 'pending' });
  return {};
});

// ================= PUBLISHER ADMIN (publisher_admin.html) =================
async function pubCredit(pubId, amt) {
  for (let k = 0; k < 3; k++) {
    const cur = (await pubTable('publishers', `id=eq.${enc(pubId)}&select=id,balance`))[0];
    if (!cur) throw new Error('Publisher nahi mila');
    const nb = r2((Number(cur.balance) || 0) + amt);
    if (nb < 0) throw new Error('Balance minus mein nahi ja sakta');
    const ok = await dbPatchReturn('publishers', `id=eq.${enc(cur.id)}&balance=eq.${enc(String(cur.balance))}`, { balance: nb });
    if (ok.length) return nb;
  }
  throw new Error('Balance update fail hua, dobara try karein');
}
adminRoute('get', '/admin/pub/list', async (req) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const [pubs, camps, leads] = await Promise.all([
    pubTable('publishers', 'select=id,name,email,balance,blocked,created_at&order=created_at.desc'),
    fetchAll('pub_campaigns', 'select=pub_id', 20000),
    fetchAll('pub_leads', 'select=pub_id,status,p1,p2', 100000)
  ]);
  const cnt = {};
  const get = id => cnt[id] || (cnt[id] = { camps: 0, clicks: 0, conv: 0, earned: 0 });
  camps.forEach(c => { get(c.pub_id).camps++; });
  leads.forEach(l => { const x = get(l.pub_id); x.clicks++; if (l.status === 'approved') { x.conv++; x.earned += (Number(l.p1) || 0) + (Number(l.p2) || 0); } });
  let rows = pubs.map(p => Object.assign({ id: p.id, name: p.name, email: p.email, balance: r2(p.balance), blocked: !!p.blocked, created_at: p.created_at },
    { camps: 0, clicks: 0, conv: 0, earned: 0 }, cnt[p.id] ? { camps: cnt[p.id].camps, clicks: cnt[p.id].clicks, conv: cnt[p.id].conv, earned: r2(cnt[p.id].earned) } : {}));
  if (q) rows = rows.filter(r => (r.id + ' ' + r.email + ' ' + r.name).toLowerCase().includes(q));
  return { rows };
});
adminRoute('get', '/admin/pub/detail', async (req) => {
  const id = String(req.query.id || '');
  const p = (await pubTable('publishers', `id=eq.${enc(id)}&select=id,name,email,balance,blocked,postback,created_at`))[0];
  if (!p) throw new Error('Publisher nahi mila');
  const [camps, leads, pays, tks] = await Promise.all([
    pubTable('pub_campaigns', `pub_id=eq.${enc(id)}&select=id,title,offer_name,rates,en,created_at&order=created_at.desc`),
    pubTable('pub_leads', `pub_id=eq.${enc(id)}&select=click_id,offer_name,event,status,p1,p2,kind,src,ip,created_at,converted_at&order=created_at.desc&limit=300`),
    pubTable('pub_payouts', `pub_id=eq.${enc(id)}&select=*&order=created_at.desc&limit=200`),
    pubTable('pub_tickets', `pub_id=eq.${enc(id)}&select=*&order=created_at.desc&limit=50`)
  ]);
  return { pub: p, camps, leads, payouts: pays, tickets: tks };
});
adminRoute('get', '/admin/pub/payouts', async (req) => {
  const st = String(req.query.status || 'pending');
  const f = st === 'all' ? '' : `status=eq.${enc(st)}&`;
  const rows = await pubTable('pub_payouts', `${f}select=*&order=created_at.desc&limit=300`);
  const ids = [...new Set(rows.map(r => r.pub_id).filter(Boolean))];
  const names = {};
  if (ids.length) (await pubTable('publishers', `id=in.(${ids.map(x => enc(x)).join(',')})&select=id,name,email`)).forEach(p => { names[p.id] = p; });
  return { rows: rows.map(r => Object.assign({}, r, { pub_name: (names[r.pub_id] || {}).name || '', pub_email: (names[r.pub_id] || {}).email || '' })) };
});
adminRoute('post', '/admin/pub/payout', async (req) => {
  const b = req.body || {}; const id = String(b.id || '');
  const st = b.status === 'paid' ? 'paid' : (b.status === 'rejected' ? 'rejected' : '');
  if (!id || !st) throw new Error('id aur status (paid ya rejected) chahiye');
  const cur = (await pubTable('pub_payouts', `id=eq.${enc(id)}&select=*`))[0];
  if (!cur) throw new Error('Payout nahi mila');
  if (cur.status !== 'pending') throw new Error('Ye payout pehle se ' + cur.status + ' hai');
  const upd = await dbPatchReturn('pub_payouts', `id=eq.${enc(id)}&status=eq.pending`, { status: st, paid_at: st === 'paid' ? new Date().toISOString() : null });
  if (!upd.length) throw new Error('Payout update nahi hua, dobara try karein');
  if (st === 'rejected') await pubCredit(cur.pub_id, pMoney(cur.amount));
  return { message: st === 'paid' ? 'Paid mark ho gaya' : 'Rejected, amount balance mein wapas' };
});
adminRoute('post', '/admin/pub/adjust', async (req) => {
  const b = req.body || {}; const id = String(b.id || ''); const amt = pMoney(b.amount);
  const note = String(b.note || '').trim().slice(0, 120);
  if (!id || !amt) throw new Error('Amount (+ ya -) chahiye');
  if (!note) throw new Error('Note likhein (kis wajah se)');
  const nb = await pubCredit(id, amt);
  return { message: 'Balance ab ' + nb + ' hai', balance: nb };
});
adminRoute('post', '/admin/pub/block', async (req) => {
  const b = req.body || {}; const id = String(b.id || '');
  const r = await dbPatchReturn('publishers', `id=eq.${enc(id)}`, { blocked: b.blocked === true });
  if (!r.length) throw new Error('Publisher nahi mila');
  return { message: b.blocked === true ? 'Band kar diya' : 'Chalu kar diya' };
});
adminRoute('post', '/admin/pub/campaign/delete', async (req) => {
  const b = req.body || {}; const id = String(b.id || ''), pid = String(b.pub_id || '');
  if (!id || !pid) throw new Error('id aur pub_id chahiye');
  await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/pub_campaigns?id=eq.${enc(id)}&pub_id=eq.${enc(pid)}`, {
    method: 'DELETE', headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
  });
  return { message: 'Campaign delete ho gaya' };
});
adminRoute('get', '/admin/pub/tickets', async () => ({ rows: await pubTable('pub_tickets', 'select=*&order=created_at.desc&limit=200') }));
adminRoute('post', '/admin/pub/reply', async (req) => {
  const b = req.body || {};
  const r = await dbPatchReturn('pub_tickets', `id=eq.${enc(String(b.id || ''))}`, { reply: String(b.reply || '').trim().slice(0, 1000) });
  if (!r.length) throw new Error('Ticket nahi mila');
  return {};
});

const PORT = process.env.PORT || 3000;
// Purane wallet clicks/conversions/credits ko ek baar UPI tables me copy karta hai (UPI screens me dikhne ke liye)
async function backfillWalletToUpi() {
  try {
    const done = await dbGet('settings', 'k=eq.wallet_upi_mirror_v1&select=v');
    if (Array.isArray(done) && done[0] && done[0].v === 'done') return;
    const clicks = await fetchAll('clicks', 'select=click_id,offer_name,created_at', 200000);
    let nC = 0;
    for (const c of clicks) {
      const m = String(c.click_id || '').match(/^([6-9]\d{9})/);
      if (!m) continue;
      if (await dbPostOk('upi_clicks', { click_id: c.click_id, upi_id: m[1] + '@wallet', offer_name: c.offer_name, created_at: c.created_at || undefined })) nC++;
    }
    const convs = await fetchAll('conversions', 'select=click_id,telegram_id,offer_name,amount,event,track_time&order=id.asc', 200000);
    let nE = 0, nP = 0;
    for (const v of convs) {
      const upi = String(v.telegram_id || '') + '@wallet';
      if (!String(v.telegram_id || '').match(/^[6-9]\d{9}$/)) continue;
      if (await dbPostOk('upi_events', { click_id: v.click_id, upi_id: upi, offer_name: v.offer_name, event: v.event, amount: v.amount, track_time: v.track_time || undefined })) nE++;
      if (Number(v.amount) > 0 && await dbPostOk('upi_payouts', { upi_id: upi, click_id: v.click_id, offer_name: v.offer_name, event: v.event, amount: v.amount, kind: 'offer', status: 'paid', created_at: v.track_time || undefined, paid_at: v.track_time || new Date().toISOString() })) nP++;
    }
    await dbUpsert('settings', { k: 'wallet_upi_mirror_v1', v: 'done' }, 'k');
    console.log('WALLET->UPI BACKFILL DONE clicks', nC, 'events', nE, 'payouts', nP);
  } catch (e) { console.error('WALLET BACKFILL', e.message); }
}
// purane wallet mirror payouts ka time (created_at) unke asli paid time par set karta hai, taki UPI aur wallet list time ke hisaab se mix dikhe
async function fixWalletPayoutTimes() {
  try {
    const done = await dbGet('settings', 'k=eq.wallet_upi_mirror_v2&select=v');
    if (Array.isArray(done) && done[0] && done[0].v === 'done') return;
    const rows = await fetchAll('upi_payouts', 'select=id,paid_at&upi_id=like.*%40wallet&kind=eq.offer&status=eq.paid', 200000);
    let n = 0;
    for (const r of rows) { if (!r.paid_at) continue; await dbPatch('upi_payouts', 'id=eq.' + r.id, { created_at: r.paid_at }); n++; }
    await dbUpsert('settings', { k: 'wallet_upi_mirror_v2', v: 'done' }, 'k');
    console.log('WALLET PAYOUT TIME FIX DONE', n);
  } catch (e) { console.error('WALLET PAYOUT FIX', e.message); }
}
app.listen(PORT, () => {
  console.log(`Running on port ${PORT}`);
  setTimeout(async () => { await backfillWalletToUpi(); await fixWalletPayoutTimes(); }, 15000);
});

setInterval(async () => {
  try { await fetchWithTimeout('https://cash-flix-dytv.onrender.com/'); } catch(e) {}
}, 14 * 60 * 1000);

  
