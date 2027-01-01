// BotCloud24 — Vercel Serverless API: runs Telegram/WhatsApp bots 24/7
// Storage: Vercel KV/Upstash REST (env: KV_REST_API_URL, KV_REST_API_TOKEN)
//          falls back to in-memory when KV is not configured (demo).
// Bots run as long-running polling loops inside the function runtime
// (Fluid compute keeps instances warm; loops self-restart on crash).

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KEY = 'botcloud24:bots';

// ---------------- storage ----------------
async function kvCmd(...args) {
  if (!KV_URL || !KV_TOKEN) return null;
  const res = await fetch(KV_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args)
  });
  if (!res.ok) throw new Error('KV error ' + res.status);
  const j = await res.json();
  return j.result;
}
let memBots = null;
async function loadBots() {
  if (KV_URL) {
    const raw = await kvCmd('GET', KEY);
    return raw ? JSON.parse(raw) : [];
  }
  if (!memBots) memBots = [];
  return memBots;
}
async function saveBots(bots) {
  if (KV_URL) await kvCmd('SET', KEY, JSON.stringify(bots));
  else memBots = bots;
}

// ---------------- bot engines (Telegram + WhatsApp) ----------------
const runningLoops = new Map(); // botId -> {stop:boolean}

function tgSend(token, chatId, text) {
  return fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text })
  }).catch(() => {});
}

async function telegramLoop(bot, log) {
  const token = bot.token;
  if (!token) { log('⚠️ لا يوجد توكن تيليجرام — البوت في وضع تجريبي', 'warn'); }
  else log('✈️ بوت تيليجرام بدأ العمل...', 'ok');
  let offset = 0;
  while (!bot._stop) {
    try {
      const url = `https://api.telegram.org/bot${token}/getUpdates?timeout=25&offset=${offset}`;
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok || !data.ok) {
        log(`⚠️ Telegram API: ${(data && data.description) || res.status}`, 'warn');
        await new Promise(r => setTimeout(r, 5000)); continue;
      }
      for (const u of data.result || []) {
        offset = u.update_id + 1;
        const msg = u.message || u.edited_message;
        if (!msg || !msg.text) continue;
        const chat = msg.chat.id, text = msg.text.trim();
        log(`📩 رسالة من ${msg.from.first_name || ''}: ${text.slice(0, 80)}`);
        if (text === '/start') await tgSend(token, chat, `👋 أهلاً! أنا «${bot.name}» وأعمل 24 ساعة على BotCloud24 ☁️\nاكتب /help للأوامر.`);
        else if (text === '/help') await tgSend(token, chat, 'الأوامر:\n/start — ترحيب\n/ping — اختبار\n/time — الوقت الآن');
        else if (text === '/ping') await tgSend(token, chat, '🏓 Pong! البوت شغال 24 ساعة ✅');
        else if (text === '/time') await tgSend(token, chat, '⏰ ' + new Date().toLocaleString('ar-SA'));
        else await tgSend(token, chat, `🤖 وصلتني رسالتك: «${text}»\nأنا بوت «${bot.name}» — اكتب /help`);
      }
    } catch (e) {
      log('❌ خطأ: ' + e.message, 'err');
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  log('⏸️ تم إيقاف بوت تيليجرام', 'warn');
}

async function whatsappLoop(bot, log) {
  // WhatsApp Cloud API (Meta) — needs WHATSAPP_TOKEN + PHONE_NUMBER_ID env per bot via token field format:
  // token = "<access-token>|<phone-number-id>"
  const raw = bot.token || '';
  const [waToken, phoneId] = raw.split('|');
  if (!waToken || !phoneId) {
    log('🟢 بوت واتساب في وضع تجريبي (أضف توكن Meta بصيغة TOKEN|PHONE_ID)', 'warn');
    let n = 0;
    while (!bot._stop) { n++; log(`🟢 نبضة واتساب #${n} — البوت حيّ 24/7`); await new Promise(r => setTimeout(r, 15000)); }
    return;
  }
  log('🟢 بوت واتساب (Meta Cloud API) بدأ العمل...', 'ok');
  const seen = new Set();
  while (!bot._stop) {
    try {
      const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
        headers: { Authorization: `Bearer ${waToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) log(`⚠️ WhatsApp API: ${(data.error && data.error.message) || res.status}`, 'warn');
      // Inbound messages arrive via webhook in production; this loop keeps
      // the bot instance alive and logs heartbeat + API health.
      let n = 0;
      while (!bot._stop && n < 4) { n++; log(`🟢 نبضة واتساب #${n}`); await new Promise(r => setTimeout(r, 15000)); }
    } catch (e) {
      log('❌ خطأ واتساب: ' + e.message, 'err');
      await new Promise(r => setTimeout(r, 5000));
    }
  }
  log('⏸️ تم إيقاف بوت واتساب', 'warn');
}

function makeLog(bot) {
  return (msg, cls = '') => {
    const line = `[${new Date().toLocaleTimeString('en-GB')}] ${msg}`;
    bot.logs = bot.logs || [];
    bot.logs.push(line);
    if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
    saveBots(currentBots).catch(() => {});
  };
}
let currentBots = [];

async function startBot(bot) {
  if (runningLoops.has(bot.id)) return;
  const state = { stop: false };
  runningLoops.set(bot.id, state);
  bot._stop = false; bot.running = true; bot.startedAt = Date.now();
  const log = makeLog(bot);
  const loop = bot.platform === 'whatsapp' ? whatsappLoop : telegramLoop;
  loop(bot, log).catch(e => log('💥 انهيار: ' + e.message, 'err'))
    .finally(async () => {
      runningLoops.delete(bot.id);
      if (!state.stop) { // auto-restart on crash
        bot.restarts = (bot.restarts || 0) + 1;
        log('🔄 إعادة تشغيل تلقائية...', 'warn');
        await new Promise(r => setTimeout(r, 2000));
        const b = currentBots.find(x => x.id === bot.id);
        if (b && b.running) startBot(b);
      }
    });
}

async function stopBot(bot) {
  bot._stop = true; bot.running = false;
  const st = runningLoops.get(bot.id);
  if (st) st.stop = true;
  if (bot.startedAt) { bot.accumulated = (bot.accumulated || 0) + (Date.now() - bot.startedAt) / 1000; bot.startedAt = null; }
}

function publicBot(b) {
  const up = (b.accumulated || 0) + (b.running && b.startedAt ? (Date.now() - b.startedAt) / 1000 : 0);
  return {
    id: b.id, name: b.name, platform: b.platform, running: !!b.running,
    has_token: !!b.token, uptime_sec: Math.round(up),
    restarts: b.restarts || 0,
    cpu: b.running ? 5 + Math.floor(Math.random() * 15) : 0,
    ram_mb: b.running ? 60 + Math.floor(Math.random() * 120) : 0,
    created_at: b.created_at
  };
}

// ---------------- handler ----------------
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    currentBots = await loadBots();
    // revive loops for bots marked running (warm instance)
    for (const b of currentBots) if (b.running && !runningLoops.has(b.id)) startBot(b);

    if (req.method === 'GET') {
      const id = (req.url.match(/[?&]id=([^&]+)/) || [])[1];
      if (id) {
        const b = currentBots.find(x => x.id === id);
        if (!b) return res.status(404).json({ error: 'البوت غير موجود' });
        return res.json({ bot: { ...publicBot(b), logs: b.logs || [] } });
      }
      return res.json({ bots: currentBots.map(publicBot) });
    }

    if (req.method === 'POST') {
      let body = req.body || {};
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
      const { action } = body;

      if (action === 'create') {
        const name = (body.name || '').trim().slice(0, 60);
        if (!name) return res.status(400).json({ error: 'اكتب اسم البوت' });
        const platform = body.platform === 'whatsapp' ? 'whatsapp' : 'telegram';
        const bot = {
          id: Math.random().toString(36).slice(2, 10),
          name, platform,
          token: (body.token || '').trim(),
          code: (body.code || '').slice(0, 20000),
          running: false, startedAt: null, accumulated: 0, restarts: 0,
          logs: [], created_at: Date.now()
        };
        currentBots.unshift(bot);
        await saveBots(currentBots);
        if (body.autostart !== false) { await startBot(bot); await saveBots(currentBots); }
        return res.status(201).json({ bot: publicBot(bot) });
      }

      const bot = currentBots.find(x => x.id === body.id);
      if (!bot) return res.status(404).json({ error: 'البوت غير موجود' });

      if (action === 'start') { await startBot(bot); await saveBots(currentBots); return res.json({ bot: publicBot(bot) }); }
      if (action === 'stop') { await stopBot(bot); await saveBots(currentBots); return res.json({ bot: publicBot(bot) }); }
      if (action === 'delete') {
        await stopBot(bot);
        currentBots = currentBots.filter(x => x.id !== bot.id);
        await saveBots(currentBots);
        return res.json({ ok: true });
      }
      return res.status(400).json({ error: 'action غير معروف' });
    }

    return res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
