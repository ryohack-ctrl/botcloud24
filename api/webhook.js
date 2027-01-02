// BotCloud24 — Telegram Webhook receiver (the permanent public URL, like ngrok but stable)
// URL shape: https://botcloud24.vercel.app/api/webhook?bot=<botId>
// Telegram POSTs updates here when the bot's webhook is enabled from the dashboard.
// FAST: replies 200 immediately, processes the update in the background.
// SAFE: dedupes repeated update_ids, caps payloads, validates the update shape.

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KEY = 'botcloud24:telegram-bots:v2';
const engine = require('../lib/engine');

async function kvCmd(...args) {
  if (!KV_URL || !KV_TOKEN) return null;
  const res = await fetch(KV_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args)
  });
  if (!res.ok) throw new Error('KV error ' + res.status);
  return (await res.json()).result;
}

// in-memory bots cache (5s) — avoids a KV read on every single update
let botsCache = null; let botsCacheAt = 0;
async function loadBots() {
  const now = Date.now();
  if (botsCache && (now - botsCacheAt) < 5000) return botsCache;
  if (KV_URL) { const raw = await kvCmd('GET', KEY); botsCache = raw ? JSON.parse(raw) : []; botsCacheAt = now; return botsCache; }
  return global.__bcBots || [];
}
let saveTimer = null; let savePending = null;
function saveBotsDebounced(bots) {
  botsCache = bots; botsCacheAt = Date.now();
  if (!KV_URL) { global.__bcBots = bots; return; }
  savePending = bots;
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    const toSave = savePending; savePending = null;
    try { await kvCmd('SET', KEY, JSON.stringify(toSave)); } catch (e) {}
  }, 800);
  if (saveTimer.unref) saveTimer.unref();
}

// dedupe: Telegram may redeliver the same update — process each id once
const seenUpdates = new Map(); // botId:updateId -> timestamp
function alreadySeen(key) {
  const now = Date.now();
  for (const [k, t] of seenUpdates) if (now - t > 10 * 60 * 1000) seenUpdates.delete(k);
  if (seenUpdates.has(key)) return true;
  seenUpdates.set(key, now);
  if (seenUpdates.size > 5000) { const first = seenUpdates.keys().next().value; seenUpdates.delete(first); }
  return false;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.method === 'GET') {
    return res.json({
      ok: true,
      service: 'BotCloud24 Webhook',
      usage: 'POST Telegram updates here: /api/webhook?bot=<botId>'
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  // parse + validate FIRST (fast reject of garbage / oversized payloads)
  let update = req.body || {};
  if (typeof update === 'string') {
    if (update.length > 100000) return res.status(413).json({ error: 'payload too large' });
    try { update = JSON.parse(update); } catch { update = {}; }
  }
  if (!update || typeof update !== 'object' || Array.isArray(update)) return res.json({ ok: true });

  try {
    const id = decodeURIComponent((req.url.match(/[?&]bot=([^&]+)/) || [])[1] || '');
    if (!id || id.length > 64) return res.status(404).json({ error: 'bot not found' });

    // dedupe BEFORE any work
    const updId = update.update_id;
    if (updId != null && alreadySeen(id + ':' + updId)) return res.json({ ok: true });

    const bots = await loadBots();
    let bot = bots.find(b => b.id === id);
    if (!bot && bots.length === 1) {
      // Stale link: the bot was deleted & recreated (new id) but Telegram
      // still posts to the OLD webhook URL. Route to the only bot instead
      // of 404ing — this is why the bot "stopped replying".
      bot = bots[0];
    }
    if (!bot || !bot.token) return res.status(404).json({ error: 'bot not found' });

    const msg = update.message || update.edited_message;
    if (!msg || typeof msg !== 'object') return res.json({ ok: true });

    // NOTE: on Vercel the function is frozen as soon as the response is
    // sent, so background work after res.json() often never runs (this is
    // why the bot stopped replying). Use waitUntil when available, else
    // process FIRST and reply afterwards.
    let waitUntilFn = null;
    try { waitUntilFn = require('@vercel/functions').waitUntil; } catch (e) {}

    const text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 4000) : '';
    const fromName = (msg.from && typeof msg.from.first_name === 'string') ? msg.from.first_name.slice(0, 60) : '';
    bot.logs = bot.logs || [];
    bot.last_activity_at = Date.now(); bot.msgs_received = (bot.msgs_received || 0) + 1;
    bot.logs.push(`[${new Date().toLocaleTimeString('en-GB')}] 📩 (Webhook) ${fromName}: ${text.slice(0, 80)}`);
    if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
    saveBotsDebounced(bots);

    // SECURITY: only trust our own domain for the webhook URL we hand to user code
    const rawHost = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').split(',')[0].trim().toLowerCase();
    const okHost = rawHost === 'botcloud24.vercel.app' || rawHost.endsWith('.vercel.app') || rawHost.startsWith('localhost');
    const whUrl = `https://${okHost ? rawHost : 'botcloud24.vercel.app'}/api/webhook?bot=${bot.id}`;

    const log = (m) => {
      bot.logs = bot.logs || [];
      bot.logs.push(`[${new Date().toLocaleTimeString('en-GB')}] ${String(m).slice(0, 500)}`);
      if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
      saveBotsDebounced(bots);
    };

    // Route into the bot's OWN code via the terminal (cached runner = instant)
    const work = (async () => {
      try {
        const handled = await engine.processUpdate(bot, update, log, whUrl);
        if (!handled && typeof bot.__onUpdate === 'function') {
          try { await bot.__onUpdate(update); } catch (e) { /* user code error */ }
        }
      } catch (e) {
        log('❌ الطرفية: ' + e.message);
      }
      // flush logs to KV before the function can be frozen/terminated
      if (KV_URL && KV_TOKEN) { try { await kvCmd('SET', KEY, JSON.stringify(bots)); } catch (e) {} }
    })();
    if (waitUntilFn) {
      res.json({ ok: true });
      waitUntilFn(work);
      return;
    }
    await work;
    if (!res.headersSent) res.json({ ok: true });
    return;
  } catch (e) {
    if (!res.headersSent) return res.status(500).json({ error: e.message });
  }
};
