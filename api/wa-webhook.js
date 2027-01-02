// BotCloud24 — WhatsApp webhook receiver + pairing link page
// GET  /api/wa-webhook?bot=<id>            -> status / pairing info (copy-ready)
// GET  /api/wa-webhook?bot=<id>&hub.mode=subscribe&hub.verify_token=...&hub.challenge=... -> Meta verification
// POST /api/wa-webhook?bot=<id>            -> incoming WhatsApp Cloud API update, routed to user code

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KEY = 'botcloud24:whatsapp-bots:v2';
const waEngine = require('../lib/whatsapp-engine');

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
let cache = null; let cacheAt = 0;
async function loadBots() {
  const now = Date.now();
  if (cache && (now - cacheAt) < 5000) return cache;
  if (KV_URL) { const raw = await kvCmd('GET', KEY); cache = raw ? JSON.parse(raw) : []; cacheAt = now; return cache; }
  return global.__bcWaBots || [];
}
let saveTimer = null; let savePending = null;
function saveDebounced(bots) {
  cache = bots; cacheAt = Date.now();
  if (!KV_URL) { global.__bcWaBots = bots; return; }
  savePending = bots;
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    const toSave = savePending; savePending = null;
    try { await kvCmd('SET', KEY, JSON.stringify(toSave)); } catch (e) {}
  }, 800);
  if (saveTimer.unref) saveTimer.unref();
}
async function flush(bots) {
  cache = bots; cacheAt = Date.now();
  if (!KV_URL) { global.__bcWaBots = bots; return; }
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  await kvCmd('SET', KEY, JSON.stringify(bots));
}
function baseUrl(req) {
  const raw = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').split(',')[0].trim().toLowerCase();
  const ok = raw === 'botcloud24.vercel.app' || raw.endsWith('.vercel.app') || raw.startsWith('localhost');
  return `https://${ok ? raw : 'botcloud24.vercel.app'}`;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const url = new URL(req.url, 'https://botcloud24.vercel.app');
  const id = url.searchParams.get('bot') || '';

  if (req.method === 'GET') {
    // Meta hub verification
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (mode === 'subscribe' && challenge) {
      try {
        const bots = await loadBots();
        const bot = bots.find(b => b.id === id) || (bots.length === 1 ? bots[0] : null);
        if (bot && bot.verify_token && token === bot.verify_token) return res.status(200).send(challenge);
        if (bot && !bot.verify_token) return res.status(200).send(challenge);
      } catch (e) {}
      return res.status(403).send('verification failed');
    }
    // pairing / status info (copy-ready)
    try {
      const bots = await loadBots();
      const bot = bots.find(b => b.id === id);
      if (!bot) return res.status(404).json({ error: 'bot not found' });
      const base = baseUrl(req);
      return res.json({
        ok: true,
        service: 'BotCloud24 WhatsApp',
        bot: bot.id,
        name: bot.name,
        running: !!bot.running,
        webhook_url: `${base}/api/wa-webhook?bot=${bot.id}`,
        verify_token: bot.verify_token || '',
        pairing_code: bot.pairing_code || '',
        qr_payload: bot.qr_payload || `${base}/api/wa-webhook?bot=${bot.id}`,
        phone_number_id: bot.phone_number_id || '',
        env_hint: 'حط في .env: WHATSAPP_TOKEN وWHATSAPP_PHONE_NUMBER_ID وWHATSAPP_VERIFY_TOKEN لنفس القيم هنا',
        setup: [
          '1) افتح meta for developers ← WhatsApp ← API Setup',
          '2) حط Webhook URL = webhook_url أعلاه',
          '3) حط Callback/Verify token = verify_token أعلاه',
          '4) انسخ الكود من حقل pairing_code والصقه في تطبيق واتساب ← الأجهزة المرتبطة ← ربط برقم الهاتف',
          '5) حط في .env ملفات بوتك: WHATSAPP_TOKEN وWHATSAPP_PHONE_NUMBER_ID'
        ]
      });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  let update = req.body || {};
  if (typeof update === 'string') {
    if (update.length > 100000) return res.status(413).json({ error: 'payload too large' });
    try { update = JSON.parse(update); } catch { update = {}; }
  }
  if (!update || typeof update !== 'object') return res.json({ ok: true });

  try {
    if (!id || id.length > 64) return res.status(404).json({ error: 'bot not found' });
    const bots = await loadBots();
    let bot = bots.find(b => b.id === id);
    if (!bot && bots.length === 1) bot = bots[0]; // stale id -> only WA bot
    if (!bot) return res.status(404).json({ error: 'bot not found' });

    const msgs = waEngine.normalizeCloudUpdate(update);
    const log = (m) => {
      bot.logs = bot.logs || [];
      bot.logs.push(`[${new Date().toLocaleTimeString('en-GB')}] ${String(m).slice(0, 500)}`);
      if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
      saveDebounced(bots);
    };
    if (msgs.length) { bot.last_activity_at = Date.now(); bot.msgs_received = (bot.msgs_received || 0) + msgs.length; }
    for (const m of msgs) log(`📩 (واتساب) ${m.pushName || m.from}: ${String(m.text || '').slice(0, 80)}`);

    let waitUntilFn = null;
    try { waitUntilFn = require('@vercel/functions').waitUntil; } catch (e) {}
    const work = (async () => {
      try { await waEngine.processWaUpdate(bot, update, log, baseUrl(req)); }
      catch (e) { log('❌ واتساب: ' + e.message); }
      if (KV_URL && KV_TOKEN) { try { await kvCmd('SET', KEY, JSON.stringify(bots)); } catch (e) {} }
    })();
    if (waitUntilFn) { res.json({ ok: true }); waitUntilFn(work); return; }
    await work;
    if (!res.headersSent) res.json({ ok: true });
    return;
  } catch (e) {
    if (!res.headersSent) return res.status(500).json({ error: e.message });
  }
};
