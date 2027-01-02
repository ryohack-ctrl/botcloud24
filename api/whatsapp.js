// BotCloud24 — WhatsApp section API (completely separate from Telegram bots)
// Storage: Vercel KV key botcloud24:whatsapp-bots:v2 (else in-memory).
// Actions: create / start / stop / delete / scan / listfiles / getpairing
const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KEY = 'botcloud24:whatsapp-bots:v2';
const waEngine = require('../lib/whatsapp-engine');
const baseEngine = require('../lib/engine');

const ADMIN_KEY = process.env.BC24_ADMIN_KEY || '';
function timingSafeEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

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
let mem = null;
let cache = null; let cacheAt = 0;
async function loadBots() {
  const now = Date.now();
  if (cache && (now - cacheAt) < 5000) return cache;
  if (KV_URL) { const raw = await kvCmd('GET', KEY); cache = raw ? JSON.parse(raw) : []; cacheAt = now; return cache; }
  if (!mem) mem = [];
  cache = mem; cacheAt = now;
  return cache;
}
let saveTimer = null; let savePending = null;
async function saveBots(bots) {
  cache = bots; cacheAt = Date.now();
  if (!KV_URL) { mem = bots; return; }
  savePending = bots;
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    const toSave = savePending; savePending = null;
    try { await kvCmd('SET', KEY, JSON.stringify(toSave)); } catch (e) {}
  }, 800);
  if (saveTimer.unref) saveTimer.unref();
}
async function flushBots(bots) {
  cache = bots; cacheAt = Date.now();
  if (!KV_URL) { mem = bots; return; }
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  await kvCmd('SET', KEY, JSON.stringify(bots));
}

function parseRepo(input) {
  const m = String(input || '').trim().match(/github\.com[:/]([^/]+)\/([^/\s.]+(?:\.[^/\s]+)?)/);
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/, '') };
}
async function ghText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'BotCloud24', Accept: 'text/plain' } });
  if (!res.ok) return null;
  return await res.text();
}
async function ghJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'BotCloud24', Accept: 'application/vnd.github+json' } });
  if (!res.ok) return null;
  return await res.json();
}
function rankEntryPath(p) {
  const name = p.split('/').pop().toLowerCase();
  if (/^(server|main|bot|app|run|start|index|whatsapp|wa)\.(py|js|mjs|cjs)$/.test(name)) return 0;
  if (/server|main|bot|app|whatsapp/i.test(name)) return 1;
  return 2;
}
async function listRepoFiles(owner, repo, branchHint) {
  const branches = [];
  const addB = b => { if (b && !branches.includes(b)) branches.push(b); };
  addB(branchHint);
  try { const info = await ghJson(`https://api.github.com/repos/${owner}/${repo}`); if (info && info.default_branch) addB(info.default_branch); } catch (e) {}
  addB('main'); addB('master');
  for (const branch of branches) {
    try {
      const tree = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      if (tree && tree.tree) {
        const files = tree.tree
          .filter(t => t.type === 'blob' && /\.(py|js|mjs|cjs)$/i.test(t.path)
            && !/(^|\/)(\.git|node_modules|__pycache__|venv|\.venv|tests?)\//i.test(t.path)
            && !/(^|\/)test_/i.test(t.path))
          .map(t => ({ path: t.path, size: t.size || 0, suggested: rankEntryPath(t.path) === 0 }))
          .sort((a, b) => rankEntryPath(a.path) - rankEntryPath(b.path) || b.size - a.size);
        if (files.length) return { files, branch };
      }
    } catch (e) {}
  }
  return { files: [], branch: branchHint || 'main' };
}
async function pickEntry(owner, repo, branch, chosen) {
  if (chosen) {
    const clean = String(chosen).trim().replace(/^\//, '');
    const code = await ghText(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${clean}`);
    if (code && code.length > 10) return { file: clean, code, branch };
  }
  const r = await listRepoFiles(owner, repo, branch);
  for (const f of r.files.slice(0, 6)) {
    const code = await ghText(`https://raw.githubusercontent.com/${owner}/${repo}/${r.branch}/${f.path}`);
    if (code && code.length > 10) return { file: f.path, code, branch: r.branch };
  }
  return null;
}

function genToken(len) {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from({ length: len || 16 }, () => a[Math.floor(Math.random() * a.length)]).join('');
}
function genPairingCode() {
  const a = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const part = () => Array.from({ length: 4 }, () => a[Math.floor(Math.random() * a.length)]).join('');
  return part() + '-' + part();
}
function baseUrl(req) {
  const raw = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').split(',')[0].trim().toLowerCase();
  const ok = raw === 'botcloud24.vercel.app' || raw.endsWith('.vercel.app') || raw.startsWith('localhost');
  return `https://${ok ? raw : 'botcloud24.vercel.app'}`;
}
function pairingFor(req, bot) {
  const base = baseUrl(req);
  return {
    webhook_url: `${base}/api/wa-webhook?bot=${bot.id}`,
    verify_token: bot.verify_token || '',
    pairing_code: bot.pairing_code || '',
    qr_payload: bot.qr_payload || `${base}/api/wa-webhook?bot=${bot.id}`,
    phone_number_id: bot.phone_number_id || '',
    ready: !!(bot.pairing_code || bot.qr_payload)
  };
}
function publicWa(req, b) {
  const up = (b.accumulated || 0) + (b.running && b.startedAt ? (Date.now() - b.startedAt) / 1000 : 0);
  return {
    id: b.id, name: b.name, repo: `${b.owner}/${b.repo}`, file: b.file || '',
    entry_file: b.entry_file || b.file || '',
    running: !!b.running, uptime_sec: Math.round(up), restarts: b.restarts || 0,
    created_at: b.created_at,
    last_activity_at: b.last_activity_at || null,
    last_log_at: b.last_log_at || null,
    msgs_received: b.msgs_received || 0,
    last_started_at: b.startedAt || null,
    edits_count: b.edits ? Object.keys(b.edits).length : 0,
    pairing: pairingFor(req, b),
    scan: b.scan || null
  };
}
const runningWa = new Set();
function makeLog(bot, allBots) {
  return (msg) => {
    const line = `[${new Date().toLocaleTimeString('en-GB')}] ${msg}`;
    bot.logs = bot.logs || [];
    bot.logs.push(line);
    if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
    saveBots(allBots).catch(() => {});
  };
}
async function startWaBot(bot, allBots, req) {
  if (runningWa.has(bot.id)) return;
  runningWa.add(bot.id);
  bot.running = true; bot.startedAt = Date.now();
  const log = makeLog(bot, allBots);
  log('🟢 واتساب: جارٍ فحص المستودع وتجهيز المكتبات...');
  const runner = await waEngine.setupWaRunner(bot, log, baseUrl(req));
  if (runner) {
    if (runner.pairingCode) bot.pairing_code = runner.pairingCode;
    if (runner.qr) bot.qr_payload = runner.qr;
    if (!bot.pairing_code) bot.pairing_code = genPairingCode();
    if (!bot.qr_payload) bot.qr_payload = pairingFor(req, bot).webhook_url;
    log('🔗 واتساب: كود الربط جاهز في بطاقة البوت — انسخه والصقه في واتساب');
  } else {
    log('⚠️ واتساب: تعذر تجهيز البوت — راجع أخطاء الفحص أعلاه');
  }
  await flushBots(allBots);
}
function stopWaBot(bot) {
  bot.running = false;
  runningWa.delete(bot.id);
  try { waEngine.stopWaRunner(bot.id); } catch (e) {}
  if (bot.startedAt) { bot.accumulated = (bot.accumulated || 0) + (Date.now() - bot.startedAt) / 1000; bot.startedAt = null; }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Key');
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    const allBots = await loadBots();

    if (req.method === 'GET') {
      const id = (req.url.match(/[?&]id=([^&]+)/) || [])[1];
      if (id) {
        const b = allBots.find(x => x.id === id);
        if (!b) return res.status(404).json({ error: 'بوت واتساب غير موجود' });
        return res.json({ bot: { ...publicWa(req, b), logs: b.logs || [] } });
      }
      return res.json({ bots: allBots.map(b => publicWa(req, b)), storage: KV_URL ? 'vercel-kv' : 'memory', secured: !!ADMIN_KEY });
    }

    if (req.method === 'POST') {
      let body = req.body || {};
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
      try { if (JSON.stringify(body).length > 200000) return res.status(413).json({ error: 'الطلب كبير جداً' }); } catch (e) {}
      const { action } = body;
      const mutating = ['create', 'start', 'stop', 'delete', 'restart', 'rename', 'pull', 'export', 'import', 'clearlogs', 'regenpair', 'savefile', 'deleteedit', 'runedit'].includes(action);
      if (mutating && ADMIN_KEY && !timingSafeEq(String(req.headers['x-admin-key'] || (body && body.admin_key) || ''), ADMIN_KEY)) {
        return res.status(401).json({ error: '🔒 تحتاج مفتاح الإدارة — ضعه في خانة «مفتاح الإدارة» بالصفحة' });
      }

      if (action === 'listfiles') {
        const parsed = parseRepo(body.repo);
        if (!parsed) return res.status(400).json({ error: 'رابط GitHub غير صحيح — الصق رابط المستودع كامل' });
        const branch = (body.branch || 'main').trim() || 'main';
        const r = await listRepoFiles(parsed.owner, parsed.repo, branch);
        return res.json({ files: r.files, branch: r.branch });
      }

      if (action === 'create') {
        const parsed = parseRepo(body.repo);
        if (!parsed) return res.status(400).json({ error: 'رابط GitHub غير صحيح — الصق رابط المستودع كامل' });
        const name = (body.name || parsed.repo).trim().slice(0, 60);
        const branch = (body.branch || 'main').trim() || 'main';
        const entryFile = String(body.entry_file || body.file || '').trim();
        if (entryFile.length > 300) return res.status(400).json({ error: 'اسم ملف التشغيل طويل جداً' });
        const fetched = await pickEntry(parsed.owner, parsed.repo, branch, entryFile);
        if (!fetched) return res.status(400).json({ error: 'ما لقيت أي ملف كود داخل المستودع. تأكد أن المستودع Public وفيه ملفات JS (أي اسم كان)' });
        const bot = {
          id: 'wa' + Math.random().toString(36).slice(2, 10),
          name, owner: parsed.owner, repo: parsed.repo, branch,
          file: fetched.file, entry_file: entryFile || fetched.file,
          code: fetched.code.slice(0, 50000),
          phone_number_id: String(body.phone_number_id || '').trim().slice(0, 40),
          verify_token: 'bc24wa_' + genToken(18),
          pairing_code: genPairingCode(),
          qr_payload: '',
          running: false, startedAt: null, accumulated: 0, restarts: 0,
          logs: [`🐙 واتساب: تم سحب ${fetched.file} من github.com/${parsed.owner}/${parsed.repo} (${fetched.code.length} حرف)`,
                 '🔍 جارٍ فحص كل الملفات واكتشاف المكتبات والأدوات...'],
          scan: null,
          created_at: Date.now()
        };
        bot.qr_payload = `${baseUrl(req)}/api/wa-webhook?bot=${bot.id}`;
        allBots.unshift(bot);
        await flushBots(allBots);
        await startWaBot(bot, allBots, req);
        await flushBots(allBots);
        return res.status(201).json({ bot: publicWa(req, bot) });
      }

      const bot = allBots.find(x => x.id === body.id);
      if (!bot) return res.status(404).json({ error: 'بوت واتساب غير موجود' });

      if (action === 'start') { await startWaBot(bot, allBots, req); await flushBots(allBots); return res.json({ bot: publicWa(req, bot) }); }
      if (action === 'stop') { stopWaBot(bot); await flushBots(allBots); return res.json({ bot: publicWa(req, bot) }); }
      if (action === 'delete') {
        stopWaBot(bot);
        const rest = allBots.filter(x => x.id !== bot.id);
        await flushBots(rest);
        return res.json({ ok: true });
      }
      if (action === 'scan') {
        const log = makeLog(bot, allBots);
        log('🔍 واتساب: إعادة فحص المستودع كامل...');
        const files = await baseEngine.fetchRepoFiles(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || bot.file);
        if (!files) { log('❌ واتساب: تعذر سحب ملفات المستودع'); return res.status(502).json({ error: 'تعذر سحب ملفات المستودع' }); }
        const scan = waEngine.scanRepo(files);
        bot.scan = { libs: scan.libs, envVars: scan.envVars, tools: scan.tools, fileCount: scan.fileCount, at: Date.now() };
        log(`🔍 واتساب: فحصت ${scan.fileCount} ملف — ${scan.libs.length} مكتبة`);
        for (const l of scan.libs) log(`📦 ${l.name}: ${l.status}`);
        await flushBots(allBots);
        return res.json({ bot: publicWa(req, bot) });
      }
      if (action === 'restart') {
        stopWaBot(bot);
        await new Promise(r => setTimeout(r, 600));
        const b2 = allBots.find(x => x.id === bot.id);
        if (b2) await startWaBot(b2, allBots, req);
        await flushBots(allBots);
        return res.json({ bot: publicWa(req, b2 || bot) });
      }
      if (action === 'rename') {
        const nm = String(body.name || '').trim().slice(0, 60);
        if (!nm) return res.status(400).json({ error: 'الاسم فاضي' });
        bot.name = nm;
        await flushBots(allBots);
        return res.json({ bot: publicWa(req, bot) });
      }
      if (action === 'pull') {
        const fetched = await pickEntry(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || '');
        if (!fetched) return res.status(502).json({ error: 'تعذر سحب آخر نسخة من GitHub' });
        bot.file = fetched.file; bot.code = fetched.code.slice(0, 50000);
        const log = makeLog(bot, allBots);
        log(`🐙 واتساب: تم سحب آخر نسخة من GitHub يدوياً: ${fetched.file}`);
        await flushBots(allBots);
        return res.json({ bot: publicWa(req, bot) });
      }
      if (action === 'clearlogs') {
        bot.logs = ['🧹 تم مسح اللوجز يدوياً من لوحة السحابة'];
        await flushBots(allBots);
        return res.json({ ok: true });
      }
      if (action === 'regenpair') {
        bot.pairing_code = genPairingCode();
        bot.qr_payload = `${baseUrl(req)}/api/wa-webhook?bot=${bot.id}`;
        const log = makeLog(bot, allBots);
        log('🔗 واتساب: تم توليد كود ربط جديد');
        await flushBots(allBots);
        return res.json({ bot: publicWa(req, bot), pairing: pairingFor(req, bot) });
      }
      if (action === 'export') {
        return res.json({ bots: allBots, exported_at: new Date().toISOString(), version: 1 });
      }
      if (action === 'import') {
        const incoming = Array.isArray(body.bots) ? body.bots : [];
        if (!incoming.length) return res.status(400).json({ error: 'ما لقيت بوتات داخل الملف' });
        const existing = new Set(allBots.map(b => b.owner + '/' + b.repo + ':' + (b.entry_file || b.file || '')));
        let added = 0, skipped = 0;
        for (const nb of incoming.slice(0, 50)) {
          if (!nb || !nb.owner || !nb.repo) { skipped++; continue; }
          const key = nb.owner + '/' + nb.repo + ':' + (nb.entry_file || nb.file || '');
          if (existing.has(key)) { skipped++; continue; }
          nb.id = 'wa' + Math.random().toString(36).slice(2, 10);
          nb.running = false; nb.startedAt = null;
          if (!nb.verify_token) nb.verify_token = 'bc24wa_' + genToken(18);
          if (!nb.pairing_code) nb.pairing_code = genPairingCode();
          nb.logs = ['📥 تمت الاستعادة من نسخة احتياطية'];
          allBots.unshift(nb); existing.add(key); added++;
        }
        await flushBots(allBots);
        return res.json({ ok: true, added, skipped });
      }
      if (action === 'listallfiles') {
        const files = await baseEngine.fetchRepoFiles(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || bot.file);
        const names = files ? Object.keys(files).sort() : [];
        const edited = bot.edits ? Object.keys(bot.edits) : [];
        return res.json({ files: names, edited, branch: bot.branch || 'main' });
      }
      if (action === 'getfile') {
        const path = String(body.path || '').trim().slice(0, 300);
        if (!path || path.includes('..')) return res.status(400).json({ error: 'مسار ملف غير صحيح' });
        if (bot.edits && bot.edits[path] !== undefined) {
          return res.json({ path, content: bot.edits[path], source: 'cloud-edit', edited: true });
        }
        const files = await baseEngine.fetchRepoFiles(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || bot.file);
        if (!files || files[path] === undefined) return res.status(404).json({ error: 'الملف غير موجود في المستودع' });
        return res.json({ path, content: files[path], source: 'github', edited: false });
      }
      if (action === 'savefile') {
        const path = String(body.path || '').trim().slice(0, 300);
        const content = String(body.content || '');
        if (!path || path.includes('..')) return res.status(400).json({ error: 'مسار ملف غير صحيح' });
        if (content.length > 180000) return res.status(413).json({ error: 'الملف كبير جداً' });
        bot.edits = bot.edits || {};
        bot.edits[path] = content;
        try { baseEngine.invalidateFiles(bot.owner, bot.repo, bot.branch || 'main'); } catch (e) {}
        const log = makeLog(bot, allBots);
        log(`✏️ واتساب: تم حفظ تعديل الملف: ${path} (${content.length} حرف) — يشتغل عند إعادة التشغيل`);
        await flushBots(allBots);
        return res.json({ ok: true, path, edited: true });
      }
      if (action === 'deleteedit') {
        const path = String(body.path || '').trim().slice(0, 300);
        if (bot.edits) delete bot.edits[path];
        try { baseEngine.invalidateFiles(bot.owner, bot.repo, bot.branch || 'main'); } catch (e) {}
        const log = makeLog(bot, allBots);
        log(`🗑️ واتساب: تم حذف تعديل الملف: ${path} — رجع لنسخة GitHub`);
        await flushBots(allBots);
        return res.json({ ok: true });
      }
      if (action === 'runedit') {
        stopWaBot(bot);
        await new Promise(r => setTimeout(r, 600));
        const b2 = allBots.find(x => x.id === bot.id);
        if (b2) await startWaBot(b2, allBots, req);
        await flushBots(allBots);
        return res.json({ ok: true, bot: publicWa(req, b2 || bot) });
      }
      if (action === 'getpairing') {
        if (!bot.pairing_code) bot.pairing_code = genPairingCode();
        if (!bot.qr_payload) bot.qr_payload = pairingFor(req, bot).webhook_url;
        await flushBots(allBots);
        return res.json({ pairing: pairingFor(req, bot) });
      }
      return res.status(400).json({ error: 'action غير معروف' });
    }
    return res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
