// BotCloud24 — Telegram Webhook receiver (the permanent public URL, like ngrok but stable)
// URL shape: https://botcloud24.vercel.app/api/webhook?bot=<botId>
// Telegram POSTs updates here when the bot's webhook is enabled from the dashboard.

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
async function loadBots() {
  if (KV_URL) { const raw = await kvCmd('GET', KEY); return raw ? JSON.parse(raw) : []; }
  return global.__bcBots || [];
}
async function saveBots(bots) {
  if (KV_URL) await kvCmd('SET', KEY, JSON.stringify(bots));
  else global.__bcBots = bots;
}

function tgSend(token, chatId, text) {
  return fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text })
  }).catch(() => {});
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

  try {
    const id = (req.url.match(/[?&]bot=([^&]+)/) || [])[1];
    let update = req.body || {};
    if (typeof update === 'string') { try { update = JSON.parse(update); } catch { update = {}; } }

    const bots = await loadBots();
    const bot = bots.find(b => b.id === id);
    if (!bot || !bot.token) return res.status(404).json({ error: 'bot not found' });

    const msg = update.message || update.edited_message;
    if (msg && msg.text) {
      const text = msg.text.trim();
      bot.logs = bot.logs || [];
      bot.logs.push(`[${new Date().toLocaleTimeString('en-GB')}] 📩 (Webhook) ${msg.from.first_name || ''}: ${text.slice(0, 80)}`);
      if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
      await saveBots(bots);

      // Route the update into the bot's OWN code via the cloud terminal:
      // setupRunner pulls the whole repo, installs its libraries, and runs
      // the chosen entry file — then the update hits the bot's handlers.
      const host = (req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || 'botcloud24.vercel.app';
      const whUrl = `https://${host}/api/webhook?bot=${bot.id}`;
      const log = (m) => {
        bot.logs = bot.logs || [];
        bot.logs.push(`[${new Date().toLocaleTimeString('en-GB')}] ${m}`);
        if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
        saveBots(bots).catch(() => {});
      };
      try {
        const handled = await engine.processUpdate(bot, update, log, whUrl);
        if (!handled && typeof bot.__onUpdate === 'function') {
          try { await bot.__onUpdate(update); } catch (e) { /* user code error */ }
        }
      } catch (e) {
        log('❌ الطرفية: ' + e.message);
      }
    }
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
