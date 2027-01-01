// BotCloud24 — bot web pages & form endpoints (the "link the bot sends" fix)
// The user's bot sends links like:  https://botcloud24.vercel.app/p/instagram?chat_id=12345
// and the page POSTs to:             /api/instagram  and  /api/otp/instagram
// Those paths used to 404 because nothing served them. This handler serves
// the bot's OWN page files (pages/<platform>.html from its GitHub repo) and
// forwards form submissions into the bot's Express routes via the terminal
// engine — so the bot's handlers (sendTo/bump/...) run exactly as written.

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

function botLog(bot, bots, msg) {
  bot.logs = bot.logs || [];
  bot.logs.push(`[${new Date().toLocaleTimeString('en-GB')}] ${String(msg).slice(0, 500)}`);
  if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
  saveBotsDebounced(bots);
}

// find the bot that owns this platform page (first running bot whose repo
// has pages/<platform>.html), optionally pinned by ?bot=<id> in the link.
async function findBotForPlatform(platform, pinnedId) {
  const bots = await loadBots();
  const candidates = pinnedId ? bots.filter(b => b.id === pinnedId) : bots;
  for (const bot of candidates) {
    if (!bot.owner || !bot.repo) continue;
    const files = await engine.fetchRepoFiles(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || bot.file);
    if (files && files[`pages/${platform}.html`] !== undefined) return { bot, bots, files };
  }
  return { bot: null, bots, files: null };
}

function safeHost(req) {
  const raw = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').split(',')[0].trim().toLowerCase();
  const ok = raw === 'botcloud24.vercel.app' || raw.endsWith('.vercel.app') || raw.startsWith('localhost');
  return ok ? raw : 'botcloud24.vercel.app';
}

// minimal Express-like req/res adapters so the bot's own route handlers run
function makeReqRes(method, path, query, body) {
  const req = {
    method, path, query: query || {}, params: {}, body: body || {},
    headers: {}, get() { return undefined; }
  };
  const res = {
    statusCode: 200, sent: false, payload: null,
    status(c) { this.statusCode = c; return this; },
    json(o) { this.sent = true; this.payload = o; return this; },
    send(x) { this.sent = true; this.payload = x; return this; },
    sendStatus(c) { this.statusCode = c; this.sent = true; return this; },
    type() { return this; }, end() { this.sent = true; return this; }
  };
  return { req, res };
}

function matchRoute(routes, method, path) {
  for (const [m, pattern, handler] of routes) {
    if (m !== 'ALL' && m !== method) continue;
    const params = {};
    const pp = pattern.split('/').filter(Boolean);
    const ap = path.split('/').filter(Boolean);
    if (pp.length !== ap.length) continue;
    let ok = true;
    for (let i = 0; i < pp.length; i++) {
      if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(ap[i]);
      else if (pp[i] !== ap[i]) { ok = false; break; }
    }
    if (ok) return { handler, params };
  }
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    const url = new URL(req.url, 'https://x');
    const pathname = url.pathname;
    const pinnedId = url.searchParams.get('bot') || '';

    // ---------- GET /p/:platform  (the link the bot sends) ----------
    const pageMatch = pathname.match(/^\/p\/([a-z0-9_-]+)$/i);
    if (pageMatch && req.method === 'GET') {
      const platform = pageMatch[1].toLowerCase();
      const { bot, bots, files } = await findBotForPlatform(platform, pinnedId);
      if (!bot) return res.status(404).send('Bot page not found — تأكد أن البوت يعمل من صفحة السحابة');
      let html = files[`pages/${platform}.html`];
      // replace the redirect placeholder like the bot itself does
      const redirectMap = { instagram: 'https://www.instagram.com/', facebook: 'https://www.facebook.com/', tiktok: 'https://www.tiktok.com/', twitter: 'https://x.com/', snapchat: 'https://www.snapchat.com/', whatsapp: 'https://web.whatsapp.com/', telegram: 'https://web.telegram.org/' };
      html = html.replace(/\{\{\s*redirect_url\s*\}\}/g, redirectMap[platform] || '#');
      // pin the form posts to THIS bot (so /api/<platform> reaches the right bot)
      html = html.replace(/\/api\//g, `/api/?bot=${bot.id}&p=`).replace(/\/api\/\?bot=/g, '/api/?bot=');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(html);
    }

    // ---------- POST /api/:platform  and  /api/otp/:platform ----------
    const apiMatch = pathname.match(/^\/api\/(otp\/)?([a-z0-9_-]+)$/i);
    if (apiMatch && req.method === 'POST') {
      const isOtp = !!apiMatch[1];
      const platform = apiMatch[2].toLowerCase();
      let body = req.body || {};
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
      if (JSON.stringify(body).length > 50000) return res.status(413).json({ ok: false, error: 'too large' });

      const routePath = isOtp ? `/api/otp/${platform}` : `/api/${platform}`;
      const targetId = url.searchParams.get('bot') || pinnedId || (body && body.bot) || '';

      // run the bot's own Express route if it has one; else forward generically
      const bots = await loadBots();
      let bot = targetId ? bots.find(b => b.id === targetId) : null;
      if (!bot) {
        const found = await findBotForPlatform(platform, '');
        bot = found.bot;
      }
      if (!bot) return res.status(404).json({ ok: false, error: 'bot not found' });

      const log = (m) => botLog(bot, bots, m);
      const whUrl = `https://${safeHost(req)}/api/webhook?bot=${bot.id}`;
      const runner = await engine.setupRunner(bot, log, whUrl);
      if (runner && runner.expressApp && runner.expressApp.routes && runner.expressApp.routes.length) {
        const hit = matchRoute(runner.expressApp.routes, 'POST', routePath);
        if (hit) {
          const { req: bReq, res: bRes } = makeReqRes('POST', routePath, {}, body);
          bReq.params = hit.params;
          await hit.handler(bReq, bRes);
          return res.status(bRes.statusCode || 200).json(bRes.payload !== null ? bRes.payload : { ok: true });
        }
      }
      // fallback: log the submission so the owner sees it in the bot card
      log(`📥 [${platform}${isOtp ? ' otp' : ''}] من صفحة البوت: ${JSON.stringify(body).slice(0, 200)}`);
      return res.json({ ok: true });
    }

    return res.status(404).json({ error: 'not found' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
