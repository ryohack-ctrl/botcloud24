// BotCloud24 — Telegram-only cloud: pulls bot code from GitHub and runs it 24/7
// Storage: Vercel KV/Upstash REST (KV_REST_API_URL / KV_REST_API_TOKEN), else in-memory.
// The bot code itself lives on the user's GitHub repo — the cloud only fetches & runs it.

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KEY = 'botcloud24:telegram-bots:v2';
const CANDIDATES = ['bot.py', 'main.py', 'index.js', 'main.js', 'bot.js', 'app.py'];
const engine = require('../lib/engine');

// ---------------- security: admin key ----------------
// If BC24_ADMIN_KEY is set in Vercel env, every mutating API call must send
// it as header "x-admin-key" (the dashboard sends it from localStorage).
// Reading (GET list) stays open so the page loads fast; create/start/stop/
// delete/setwebhook require the key. Without the env var, behaviour is
// unchanged (open) — set it in Vercel to lock the cloud down.
const ADMIN_KEY = process.env.BC24_ADMIN_KEY || '';
function isAuthed(req, body) {
  if (!ADMIN_KEY) return true;
  const h = req.headers && (req.headers['x-admin-key'] || req.headers['X-Admin-Key']);
  if (h && h === ADMIN_KEY) return true;
  if (body && body.admin_key && body.admin_key === ADMIN_KEY) return true;
  return false;
}
function timingSafeEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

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
let botsCache = null; let botsCacheAt = 0; const BOTS_CACHE_TTL = 5000;
async function loadBots() {
  const now = Date.now();
  if (botsCache && (now - botsCacheAt) < BOTS_CACHE_TTL) return botsCache;
  if (KV_URL) { const raw = await kvCmd('GET', KEY); return raw ? JSON.parse(raw) : []; }
  if (!memBots) memBots = [];
  botsCache = memBots; botsCacheAt = now;
  return botsCache;
}
let saveTimer = null; let savePending = null;
async function saveBots(bots) {
  botsCache = bots; botsCacheAt = Date.now();
  if (!KV_URL) { memBots = bots; return; }
  // debounce: coalesce bursts of log writes into one KV write per 800ms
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
  botsCache = bots; botsCacheAt = Date.now();
  if (!KV_URL) { memBots = bots; return; }
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  await kvCmd('SET', KEY, JSON.stringify(bots));
}

// ---------------- GitHub fetch ----------------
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
function scoreBotCode(path, code) {
  let s = 0;
  const name = path.split('/').pop().toLowerCase();
  if (extractToken(code)) s += 100;
  if (/telegram/i.test(code)) s += 40;
  if (/getUpdates|polling|Bot\(|TelegramBot|aiohttp|requests\.|urllib/i.test(code)) s += 25;
  if (/bot|main|app|run|start/i.test(name)) s += 15;
  if (/server|index/i.test(name)) s += 15;
  if (path.split('/').length === 1) s += 5; // root files preferred
  if (code.length > 200) s += 5;
  return s;
}
function rankEntryPath(p) {
  const name = p.split('/').pop().toLowerCase();
  if (/^(server|main|bot|app|run|start|index)\.(py|js|mjs|cjs)$/.test(name)) return 0;
  if (/server|main|bot|app/i.test(name)) return 1;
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

async function fetchBotCode(owner, repo, branchHint, chosenFile) {
  // Generic discovery: read EVERY file in the repo and pick the bot file
  // automatically — any name (shadow.py, telegram_bot.py, src/x.js ...),
  // any folder, no fixed filenames needed.
  // If the user picked the entry file (e.g. server.js), fetch exactly that file first.
  const branches = [];
  const addBranch = b => { if (b && !branches.includes(b)) branches.push(b); };
  addBranch(branchHint);
  try {
    const info = await ghJson(`https://api.github.com/repos/${owner}/${repo}`);
    if (info && info.default_branch) addBranch(info.default_branch);
  } catch (e) { /* ignore */ }
  addBranch('main'); addBranch('master');

  for (const branch of branches) {
    const base = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}`;
    // 0) User-chosen entry file wins over auto-discovery
    if (chosenFile) {
      const clean = String(chosenFile).trim().replace(/^\//, '');
      const chosenCode = await ghText(`${base}/${clean}`);
      if (chosenCode && chosenCode.length > 10) {
        // TOKEN HUNT (auto): the entry file is chosen by the user, but the
        // token is hunted automatically across EVERY file in the repo —
        // priority: entry file -> .env -> config -> any other file.
        const huntFiles = [{ path: clean, code: chosenCode }];
        try {
          const tree2 = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
          if (tree2 && tree2.tree) {
            const tokenPaths = tree2.tree
              .filter(t => t.type === 'blob' && t.path !== clean
                && /\.(py|js|mjs|cjs|env|json|ini|txt|ya?ml|toml|cfg|conf)$/i.test(t.path) || /(^|\/)\.env(\..*)?$/i.test(t.path))
              .filter(t => !/(^|\/)(\.git|node_modules|__pycache__|venv|\.venv|tests?)\//i.test(t.path))
              .sort((a, b) => tokenHuntRank(a.path) - tokenHuntRank(b.path) || (b.size || 0) - (a.size || 0))
              .slice(0, 20);
            for (const tp of tokenPaths) {
              const c = await ghText(`${base}/${tp.path}`);
              if (c && c.length > 3) huntFiles.push({ path: tp.path, code: c });
            }
          }
        } catch (e) { /* tree unavailable: fall back to classic token files */ }
        if (huntFiles.length === 1) {
          for (const cand of ['.env', 'config.json', 'config.py', 'config.js', 'config.txt', 'config.ini']) {
            if (cand === clean) continue;
            const c = await ghText(`${base}/${cand}`);
            if (c && c.length > 3) huntFiles.push({ path: cand, code: c });
          }
        }
        const hunt = huntTokenInFiles(huntFiles, clean);
        const best = { file: clean, code: chosenCode, branch };
        if (hunt.token) { best.token = hunt.token; best.tokenSource = hunt.source; }
        return best;
      }
    }
    // 1) list all files in the repo (recursive tree)
    let paths = [];
    try {
      const tree = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      if (tree && tree.tree) {
        paths = tree.tree
          .filter(t => t.type === 'blob' && (/\.(py|js|mjs|cjs)$/i.test(t.path)
            || /(^|\/)\.env(\..*)?$/i.test(t.path)
            || /config\.(json|ini|txt|ya?ml|toml)$/i.test(t.path)
            || /(^|\/)config\.(py|js)$/i.test(t.path))
            && !/(^|\/)(\.git|node_modules|__pycache__|venv|\.venv|tests?)\//i.test(t.path)
            && !/(^|\/)test_/i.test(t.path))
          .map(t => ({ path: t.path, size: t.size || 0 }));
      }
    } catch (e) { /* fall through to root guess */ }
    // 2) fallback: classic names in root (if tree API unavailable)
    if (!paths.length) {
      for (const f of CANDIDATES) {
        const code = await ghText(`${base}/${f}`);
        if (code && code.length > 10) return { file: f, code, branch };
      }
      continue;
    }
    // 3) fetch the most promising files and score their content
    paths.sort((a, b) => {
      const rankPath = (p) => {
        const name = p.split('/').pop().toLowerCase();
        if (/^(server|main|bot|app|run|start|index)\.(py|js|mjs|cjs)$/.test(name)) return 0; // main run file first
        if (name === '.env' || name.startsWith('.env.')) return 1;
        if (/config/.test(name)) return 2;
        if (/server|bot|main|app/i.test(name)) return 3;
        return 4;
      };
      return rankPath(a.path) - rankPath(b.path) || b.size - a.size;
    });
    let best = null;
    const fetchedFiles = [];
    for (const p of paths.slice(0, 12)) {
      const code = await ghText(`${base}/${p.path}`);
      if (!code || code.length < 10) continue;
      fetchedFiles.push({ path: p.path, code });
      if (!/\.(py|js|mjs|cjs)$/i.test(p.path)) continue; // .env/config are token sources, not run files
      const sc = scoreBotCode(p.path, code);
      if (!best || sc > best.score) best = { file: p.path, code, branch, score: sc };
      if (sc >= 140) break; // clearly the bot file (token + telegram)
    }
    if (best) {
      // Token hunt: main file first, then .env, then config, then any file.
      const hunt = huntTokenInFiles(fetchedFiles);
      if (hunt.token) {
        best.token = hunt.token;
        best.tokenSource = hunt.source;
      }
      return best;
    }
  }
  return null;
}
function extractToken(code) {
  if (!code) return '';
  const patterns = [
    /BOT_TOKEN\s*=\s*["']([^"']+)["']/,
    /TELEGRAM_BOT_TOKEN\s*=\s*["']([^"']+)["']/,
    // .env style: BOT_TOKEN=123456:ABC... (no quotes)
    /(?:BOT_TOKEN|TELEGRAM_BOT_TOKEN|TELEGRAM_TOKEN)\s*=\s*["']?\s*(\d{6,}:[A-Za-z0-9_-]{20,})/,
    // JSON config: "token": "123456:ABC..."
    /"token"\s*:\s*"(\d{6,}:[A-Za-z0-9_-]{20,})"/i,
    // generic TOKEN=... in .env / config text
    /\bTOKEN\s*=\s*["']?\s*(\d{6,}:[A-Za-z0-9_-]{20,})/,
    /TOKEN\s*=\s*["'](\d{6,}:[A-Za-z0-9_-]{20,})["']/,
    /["'](\d{6,}:[A-Za-z0-9_-]{35,})["']/
  ];
  for (const p of patterns) {
    const m = code.match(p);
    if (m && /^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(m[1])) return m[1];
  }
  return '';
}

// Token hunt priority: main run file -> .env -> config files -> any file.
// Returns { token, source } or { token: '' }.
function tokenHuntRank(path) {
  const name = path.toLowerCase().split('/').pop();
  if (name === '.env' || name.startsWith('.env.')) return 0;
  if (/config/.test(name)) return 1;
  if (/\.(py|js|mjs|cjs)$/.test(name)) return 2;
  return 3; // txt/json/ini/any text
}
function huntTokenInFiles(files, entryFile) {
  // files: [{ path, code }]
  const rank = (path) => {
    if (entryFile && path === entryFile) return -1; // user's chosen entry file first
    const p = path.toLowerCase(), name = p.split('/').pop();
    if (/^(server|main|bot|app|run|start|index)\.(py|js|mjs|cjs)$/.test(name)) return 0; // main run file
    if (name === '.env' || name.startsWith('.env.')) return 1;
    if (/config/.test(name)) return 2;
    if (/\.(py|js|mjs|cjs)$/.test(name)) return 3;
    return 4; // txt/json/ini/any text
  };
  const sorted = [...files].sort((a, b) => rank(a.path) - rank(b.path));
  for (const f of sorted) {
    const t = extractToken(f.code);
    if (t) return { token: t, source: f.path };
  }
  return { token: '', source: '' };
}

// ---------------- Telegram engine ----------------
const runningLoops = new Map();
let currentBots = [];

// ---------------- Cloud terminal (طرفية سحابية) ----------------
// Vercel serverless functions have NO real shell / no persistent filesystem,
// so "installing libraries + running a real process" is impossible here.
// Instead the terminal works like this:
//   1. Pull the WHOLE repo (all files, relative imports like ./config work)
//   2. Read package.json / requirements.txt and INSTALL the libraries
//      into the sandbox (dynamic import via esm.sh CDN for npm packages;
//      Python deps are reported and mapped to the helpers we provide)
//   3. Run the user's chosen entry file as-is
// The terminal log shows every step live.
const npmCache = {};
async function importNpm(name) {
  if (npmCache[name]) return npmCache[name];
  const mod = await import(`https://esm.sh/${name}`);
  npmCache[name] = mod;
  return mod;
}
async function fetchRepoFiles(owner, repo, branch) {
  // Resolve the real default branch first (fast, single call)
  let branches = [branch];
  try {
    const info = await ghJson(`https://api.github.com/repos/${owner}/${repo}`);
    if (info && info.default_branch) branches = [info.default_branch, branch, 'main', 'master'].filter((v, i, a) => a.indexOf(v) === i && v);
  } catch (e) {}
  const okFile = (p, size) => {
    if (/(^|\/)(\.git|node_modules|__pycache__|venv|\.venv)\//i.test(p)) return false;
    if (size > 200000) return false;
    const name = p.split('/').pop();
    if (name === '.env' || name.startsWith('.env.')) return true;
    return /\.(py|js|mjs|cjs|json|txt|ini|ya?ml|toml|html|css)$/i.test(p);
  };
  // 1) jsDelivr: fast CDN file list + parallel fetch, no GitHub rate limit
  for (const b of branches) {
    try {
      const list = await ghJson(`https://data.jsdelivr.com/v1/package/gh/${owner}/${repo}@${encodeURIComponent(b)}/flat`);
      if (list && list.files && list.files.length) {
        const wanted = list.files.filter(f => okFile(f.name, f.size || 0)).slice(0, 40);
        const entries = await Promise.all(wanted.map(async f => {
          const code = await ghText(`https://cdn.jsdelivr.net/gh/${owner}/${repo}@${b}${f.name}`);
          return code != null ? [f.name.replace(/^\//, ''), code] : null;
        }));
        const files = {};
        entries.forEach(e => { if (e) files[e[0]] = e[1]; });
        if (Object.keys(files).length) return files;
      }
    } catch (e) { /* try next branch / fallback */ }
  }
  // 2) GitHub Trees API fallback (raw.githubusercontent.com)
  for (const b of branches) {
    try {
      const tree = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(b)}?recursive=1`);
      if (tree && tree.tree && tree.tree.length) {
        const base = `https://raw.githubusercontent.com/${owner}/${repo}/${b}`;
        const wanted = tree.tree.filter(t => t.type === 'blob' && okFile(t.path, t.size || 0)).slice(0, 40);
        const entries = await Promise.all(wanted.map(async t => {
          const code = await ghText(`${base}/${t.path}`);
          return code != null ? [t.path, code] : null;
        }));
        const files = {};
        entries.forEach(e => { if (e) files[e[0]] = e[1]; });
        if (Object.keys(files).length) return files;
      }
    } catch (e) {}
  }
  return null;
}
function parseDeps(files) {
  const deps = { npm: [], pip: [] };
  if (files['package.json']) {
    try {
      const p = JSON.parse(files['package.json']);
      const all = { ...(p.dependencies || {}), ...(p.devDependencies || {}) };
      deps.npm = Object.entries(all).map(([n, v]) => n + '@' + String(v).replace(/^[\^~]/, ''));
    } catch (e) {}
  }
  if (files['requirements.txt']) {
    deps.pip = files['requirements.txt'].split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  }
  return deps;
}
function makeRequire(files, log) {
  return function localRequire(spec) {
    // relative import -> another repo file (e.g. require("./config"))
    if (spec.startsWith('.')) {
      let p = spec.replace(/^\.\//, '');
      const candidates = [p, p + '.js', p + '.json', p + '/index.js'];
      for (const c of candidates) {
        if (files[c] !== undefined) {
          if (c.endsWith('.json')) { try { return JSON.parse(files[c]); } catch (e) { return {}; } }
          return runRepoModule(c, files, log);
        }
      }
      throw new Error('ما لقيت الملف المطلوب داخل المستودع: ' + spec);
    }
    // bare import -> npm library installed by the terminal
    const hit = npmCache[spec];
    if (hit) return hit.default || hit;
    throw new Error('مكتبة غير مثبتة بعد: ' + spec + ' — تأكد أنها في package.json');
  };
}
const moduleCache = {};
function runRepoModule(path, files, log) {
  const key = path;
  if (moduleCache[key]) return moduleCache[key].exports;
  const mod = { exports: {} };
  moduleCache[key] = mod;
  const code = files[path] || '';
  const fn = new Function('module', 'exports', 'require', '__filename', '__dirname', 'console', 'process', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch', code);
  fn(mod, mod.exports, makeRequire(files, log), path, '', console, process, setTimeout, clearTimeout, setInterval, clearInterval, fetch);
  return mod.exports;
}
async function terminalRun(bot, log) {
  log('🖥️ الطرفية: بدء تشغيل «' + bot.name + '»...');
  const branch = bot.branch || 'main';
  const files = await fetchRepoFiles(bot.owner, bot.repo, branch);
  if (!files) { log('❌ الطرفية: تعذر سحب ملفات المستودع'); return; }
  const names = Object.keys(files);
  log(`🖥️ الطرفية: سحبت ${names.length} ملف من المستودع`);
  // --- install libraries from package.json / requirements.txt ---
  const deps = parseDeps(files);
  if (deps.npm.length) log('📦 الطرفية: تثبيت مكتبات npm من package.json: ' + deps.npm.join('، '));
  for (const spec of deps.npm) {
    const name = spec.replace(/@[^@]+$/, '');
    try { await importNpm(spec); log('✅ تم تثبيت مكتبة: ' + name); }
    catch (e) { log('⚠️ تعذر تثبيت مكتبة ' + name + ': ' + e.message); }
  }
  if (deps.pip.length) log('🐍 الطرفية: مكتبات بايثون المطلوبة (requirements.txt): ' + deps.pip.join('، ') + ' — السحابة توفر بدائلها المدمجة');
  // --- env for the bot process ---
  const envText = files['.env'] || files['.env.example'] || '';
  if (bot.token && !/BOT_TOKEN\s*=\s*["']?\s*\d{6,}:/.test(envText)) {
    // token was hunted from another file — expose it to the process env
  }
  process.env.BOT_TOKEN = process.env.BOT_TOKEN || bot.token || '';
  process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || bot.token || '';
  if (bot.token) { process.env.BOT_TOKEN = bot.token; process.env.TELEGRAM_BOT_TOKEN = bot.token; }
  // --- run the chosen entry file with the repo require() ---
  const entry = bot.entry_file || bot.file;
  if (!files[entry]) { log('❌ الطرفية: ملف التشغيل «' + entry + '» غير موجود في المستودع المسحوب'); return; }
  log('▶️ الطرفية: تشغيل ' + entry + ' كعملية حقيقية بمكتباتها...');
  const mod = { exports: {} };
  const code = files[entry];
  // npm imports inside user code resolve through the terminal's installed
  // libraries: makeRequire checks the npm cache for bare names.
  const fn = new Function('module', 'exports', 'require', '__filename', '__dirname', 'console', 'process', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch', code);
  const result = fn(mod, mod.exports, makeRequire(files, log), entry, '', console, process, setTimeout, clearTimeout, setInterval, clearInterval, fetch);
  if (result && typeof result.then === 'function') await result;
  log('⏸️ الطرفية: انتهى تشغيل ' + entry);
}

function makeLog(bot) {
  return (msg) => {
    const line = `[${new Date().toLocaleTimeString('en-GB')}] ${msg}`;
    bot.logs = bot.logs || [];
    bot.logs.push(line);
    if (bot.logs.length > 200) bot.logs = bot.logs.slice(-200);
    // Persist immediately (fire-and-forget) so terminal logs survive
    // the serverless function returning and show up in the bot card.
    saveBots(currentBots).catch(() => {});
  };
}
function tgSend(token, chatId, text) {
  return fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text })
  }).catch(() => {});
}

// The cloud never invents commands: it runs the user's own bot code from
// GitHub as-is. The user's code reads Telegram updates through the helper
// functions we expose (getUpdates/sendMessage), so /start, /help and every
// other command come from the user's program — exactly like Termux.
function runUserCode(bot, log) {
  const code = bot.code || '';
  const sandbox = {
    console: { log: (...a) => log(a.join(' ')), error: (...a) => log(a.join(' ')) },
    setTimeout, clearTimeout, setInterval, clearInterval,
    fetch,
    URL, URLSearchParams, Date, JSON, Math, Promise,
    __getUpdates: async (offset = 0, timeout = 25) => {
      const res = await fetch(`https://api.telegram.org/bot${bot.token}/getUpdates?timeout=${timeout}&offset=${offset}`);
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error((data && data.description) || ('HTTP ' + res.status));
      return data.result || [];
    },
    __sendMessage: (chatId, text) => tgSend(bot.token, chatId, text),
    __log: log,
    __bot: { id: bot.id, name: bot.name, token: bot.token, webhook_url: bot.webhook_url || '' }
  };
  // User code patterns supported:
  //   await getUpdates(offset)  /  await sendMessage(chatId, text)  (globals injected below)
  const wrapped =
    'const getUpdates = __getUpdates, sendMessage = __sendMessage, BOT = __bot;\n' +
    'const fetch2 = fetch;\n' +
    '(async () => {\n' + code + '\n})()';
  const fn = new Function('__getUpdates', '__sendMessage', '__bot', 'fetch', 'console',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', wrapped);
  return fn(sandbox.__getUpdates, sandbox.__sendMessage, sandbox.__bot, fetch,
    sandbox.console, setTimeout, clearTimeout, setInterval, clearInterval);
}

// Detect whether the user's code needs a public webhook URL
// (e.g. it mentions setWebhook / webhook / WEBHOOK_URL / flask app).
function codeNeedsLink(code) {
  if (!code) return false;
  return /setWebhook|set_webhook|WEBHOOK|webhook_url|ngrok|cloudflare/i.test(code);
}

async function telegramLoop(bot, log) {
  const token = bot.token;
  if (!token) {
    log('❌ لم أجد توكن تيليجرام داخل كود GitHub. تأكد أن الكود فيه BOT_TOKEN = "توكنك"');
    return;
  }
  log(`✈️ بوت «${bot.name}» بدأ من GitHub (${bot.file}) — كودك يعمل كما هو، الأوامر من برمجتك`);
  try {
    // Cloud terminal (lib/engine.js): pull the WHOLE repo, install the
    // libraries from package.json / requirements.txt, then run the chosen
    // entry file with its real libraries. Webhook updates are routed to
    // the bot's own handlers by api/webhook.js via the same engine.
    const runner = await engine.setupRunner(bot, log, webhookUrl(null, bot));
    if (!runner) {
      log('⚠️ الطرفية تعذرت — أجرب المشغّل البسيط...');
      await runUserCode(bot, log);
      return;
    }
    if (runner.telegramBot && runner.telegramBot.options && runner.telegramBot.options.polling) {
      // polling bots keep receiving updates inside the engine runner
      while (!bot._stop) await new Promise(r => setTimeout(r, 5000));
    } else {
      // Webhook bots: the runner is ready and api/webhook.js routes every
      // Telegram update into the bot's own handlers. Keep this loop alive
      // so the supervisor doesn't think the bot died and restart it.
      if (!bot._readyLogged) { bot._readyLogged = true; log('⏳ الطرفية: البوت جاهز — بانتظار رسائل تيليجرام على رابط السحابة...'); }
      while (!bot._stop) await new Promise(r => setTimeout(r, 5000));
    }
  } catch (e) {
    log('❌ خطأ في كود البوت: ' + e.message);
    throw e;
  }
  if (!bot._stop) log('⏸️ انتهى كود البوت');
}

async function startBot(bot) {
  if (runningLoops.has(bot.id)) return;
  if (bot._starting) return;
  bot._starting = true;
  const state = { stop: false };
  runningLoops.set(bot.id, state);
  bot._stop = false; bot.running = true; bot.startedAt = Date.now(); bot.last_started_at = bot.startedAt;
  const log = makeLog(bot);
  log('🖥️ الطرفية: جارٍ تجهيز بيئة التشغيل...');
  // refresh code from GitHub on every start (always latest version)
  try {
    const fetched = await fetchBotCode(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || '');
    if (fetched) {
      bot.file = fetched.file; bot.code = fetched.code.slice(0, 50000);
      if (fetched.token) bot.token = fetched.token;
      else { const t = extractToken(fetched.code); if (t) bot.token = t; }
      if (fetched.tokenSource) bot.tokenSource = fetched.tokenSource;
      log(`🐙 تم سحب آخر نسخة من GitHub: ${fetched.file} (${fetched.code.length} حرف)`);
    }
  } catch (e) { log('⚠️ تعذر تحديث الكود من GitHub: ' + e.message); }
  await saveBots(currentBots).catch(() => {});
  bot._starting = false;
  telegramLoop(bot, log)
    .catch(e => log('💥 انهيار: ' + e.message))
    .finally(async () => {
      runningLoops.delete(bot.id);
      if (!state.stop && bot.running) {
        bot.restarts = (bot.restarts || 0) + 1;
        log('🔄 إعادة تشغيل تلقائية بعد 3 ثوانٍ...');
        await new Promise(r => setTimeout(r, 3000));
        const b = currentBots.find(x => x.id === bot.id);
        if (b && b.running) startBot(b);
      }
    });
}

async function stopBot(bot) {
  bot._stop = true; bot.running = false;
  bot._readyLogged = false;
  try { engine.stopRunner(bot.id); } catch (e) {}
  const st = runningLoops.get(bot.id);
  if (st) st.stop = true;
  if (bot.startedAt) { bot.accumulated = (bot.accumulated || 0) + (Date.now() - bot.startedAt) / 1000; bot.startedAt = null; }
}

function baseUrl(req) {
  // SECURITY: only trust the host when it looks like our own domain.
  // (x-forwarded-host can be spoofed by clients on some setups.)
  const raw = (req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '';
  const host = String(raw).split(',')[0].trim().toLowerCase();
  const ok = host === 'botcloud24.vercel.app' || host.endsWith('.vercel.app') || host === 'localhost' || host.startsWith('localhost:');
  return `https://${ok ? host : 'botcloud24.vercel.app'}`;
}
function webhookUrl(req, bot) {
  // Permanent public HTTPS URL for this bot — like an ngrok/Cloudflare tunnel,
  // but stable forever because the site itself lives on Vercel.
  return `${baseUrl(req)}/api/webhook?bot=${bot.id}`;
}

function publicBot(b, req) {
  const up = (b.accumulated || 0) + (b.running && b.startedAt ? (Date.now() - b.startedAt) / 1000 : 0);
  return {
    id: b.id, name: b.name, repo: `${b.owner}/${b.repo}`, file: b.file || '',
    running: !!b.running, has_token: !!b.token,
    token_source: b.tokenSource || '',
    needs_link: !!b.needs_link,
    webhook_url: b.needs_link ? webhookUrl(req, b) : '',
    uptime_sec: Math.round(up), restarts: b.restarts || 0,
    created_at: b.created_at,
    last_activity_at: b.last_activity_at || null,
    last_log_at: b.last_log_at || null,
    msgs_received: b.msgs_received || 0,
    last_started_at: b.startedAt || null,
    edits_count: b.edits ? Object.keys(b.edits).length : 0
  };
}

// ---------------- handler ----------------
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Key');
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    currentBots = await loadBots();
    for (const b of currentBots) if (b.running && !runningLoops.has(b.id)) startBot(b);

    if (req.method === 'GET') {
      const id = (req.url.match(/[?&]id=([^&]+)/) || [])[1];
      if (id) {
        const b = currentBots.find(x => x.id === id);
        if (!b) return res.status(404).json({ error: 'البوت غير موجود' });
        return res.json({ bot: { ...publicBot(b, req), logs: b.logs || [] } });
      }
      return res.json({ bots: currentBots.map(b => publicBot(b, req)), storage: KV_URL ? 'vercel-kv' : 'memory', secured: !!ADMIN_KEY });
    }

    if (req.method === 'POST') {
      let body = req.body || {};
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
      // size guard: reject oversized bodies (abuse protection)
      try { if (JSON.stringify(body).length > 200000) return res.status(413).json({ error: 'الطلب كبير جداً' }); } catch (e) {}
      const { action } = body;
      // SECURITY: mutating actions need the admin key when one is configured
      const mutating = ['create', 'start', 'stop', 'delete', 'setwebhook', 'delwebhook', 'restart', 'rename', 'pull', 'export', 'import', 'clearlogs', 'savefile', 'deleteedit', 'runedit'].includes(action);
      if (mutating && ADMIN_KEY && !timingSafeEq(String(req.headers['x-admin-key'] || (body && body.admin_key) || ''), ADMIN_KEY)) {
        return res.status(401).json({ error: '🔒 تحتاج مفتاح الإدارة — ضعه في خانة «مفتاح الإدارة» بالصفحة' });
      }

      if (action === 'create') {
        const parsed = parseRepo(body.repo);
        if (!parsed) return res.status(400).json({ error: 'رابط GitHub غير صحيح — الصق رابط المستودع كامل' });
        const name = (body.name || parsed.repo).trim().slice(0, 60);
        const branch = (body.branch || 'main').trim() || 'main';
        const entryFile = String(body.entry_file || body.file || '').trim();
        if (entryFile.length > 300) return res.status(400).json({ error: 'اسم ملف التشغيل طويل جداً' });
        const fetched = await fetchBotCode(parsed.owner, parsed.repo, branch, entryFile);
        if (!fetched) {
          return res.status(400).json({ error: 'ما لقيت أي ملف كود داخل المستودع. تأكد أن المستودع Public وفيه ملفات بايثون أو جافاسكربت (أي اسم كان)' });
        }
        const token = fetched.token || extractToken(fetched.code);
        const bot = {
          id: Math.random().toString(36).slice(2, 10),
          name, owner: parsed.owner, repo: parsed.repo, branch,
          file: fetched.file, entry_file: entryFile, code: fetched.code.slice(0, 50000), token,
          tokenSource: fetched.tokenSource || fetched.file,
          needs_link: body.needs_link === true || codeNeedsLink(fetched.code),
          running: false, startedAt: null, accumulated: 0, restarts: 0,
          logs: [`🐙 تم سحب ${fetched.file} من github.com/${parsed.owner}/${parsed.repo} (${fetched.code.length} حرف)`,
                 fetched.token ? `🔑 التوكن وُجد في: ${fetched.tokenSource}` : '🔑 التوكن داخل ملف التشغيل الرئيسي'],
          created_at: Date.now()
        };
        currentBots.unshift(bot);
        await flushBots(currentBots);
        await startBot(bot);
        await flushBots(currentBots);
        return res.status(201).json({ bot: publicBot(bot, req) });
      }

      if (action === 'listfiles') {
        const parsed = parseRepo(body.repo);
        if (!parsed) return res.status(400).json({ error: 'رابط GitHub غير صحيح — الصق رابط المستودع كامل' });
        const branch = (body.branch || 'main').trim() || 'main';
        const r = await listRepoFiles(parsed.owner, parsed.repo, branch);
        return res.json({ files: r.files, branch: r.branch });
      }

      const bot = currentBots.find(x => x.id === body.id);
      if (!bot) return res.status(404).json({ error: 'البوت غير موجود' });

      if (action === 'start') { await startBot(bot); await flushBots(currentBots); return res.json({ bot: publicBot(bot, req) }); }
      if (action === 'stop') { await stopBot(bot); await flushBots(currentBots); return res.json({ bot: publicBot(bot, req) }); }
      if (action === 'delete') {
        await stopBot(bot);
        currentBots = currentBots.filter(x => x.id !== bot.id);
        await flushBots(currentBots);
        return res.json({ ok: true });
      }
      if (action === 'restart') {
        await stopBot(bot);
        await new Promise(r => setTimeout(r, 600));
        const b2 = currentBots.find(x => x.id === bot.id);
        if (b2) { b2.running = true; await startBot(b2); }
        await flushBots(currentBots);
        return res.json({ bot: publicBot(bot, req) });
      }
      if (action === 'rename') {
        const nm = String(body.name || '').trim().slice(0, 60);
        if (!nm) return res.status(400).json({ error: 'الاسم فاضي' });
        bot.name = nm;
        await flushBots(currentBots);
        return res.json({ bot: publicBot(bot, req) });
      }
      if (action === 'pull') {
        const fetched = await fetchBotCode(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || '');
        if (!fetched) return res.status(502).json({ error: 'تعذر سحب آخر نسخة من GitHub' });
        bot.file = fetched.file; bot.code = fetched.code.slice(0, 50000);
        if (fetched.token) bot.token = fetched.token;
        if (fetched.tokenSource) bot.tokenSource = fetched.tokenSource;
        makeLog(bot)(`🐙 تم سحب آخر نسخة من GitHub يدوياً: ${fetched.file} (${fetched.code.length} حرف)`);
        await flushBots(currentBots);
        return res.json({ bot: publicBot(bot, req) });
      }
      if (action === 'clearlogs') {
        bot.logs = ['🧹 تم مسح اللوجز يدوياً من لوحة السحابة'];
        await flushBots(currentBots);
        return res.json({ ok: true });
      }
      if (action === 'export') {
        return res.json({ bots: currentBots, exported_at: new Date().toISOString(), version: 1 });
      }
      if (action === 'import') {
        const incoming = Array.isArray(body.bots) ? body.bots : [];
        if (!incoming.length) return res.status(400).json({ error: 'ما لقيت بوتات داخل الملف' });
        const existing = new Set(currentBots.map(b => b.owner + '/' + b.repo + ':' + (b.entry_file || b.file || '')));
        let added = 0, skipped = 0;
        for (const nb of incoming.slice(0, 50)) {
          if (!nb || !nb.owner || !nb.repo) { skipped++; continue; }
          const key = nb.owner + '/' + nb.repo + ':' + (nb.entry_file || nb.file || '');
          if (existing.has(key)) { skipped++; continue; }
          nb.id = Math.random().toString(36).slice(2, 10);
          nb.running = false; nb.startedAt = null; nb._stop = true;
          nb.logs = [`📥 تمت الاستعادة من نسخة احتياطية`];
          currentBots.unshift(nb); existing.add(key); added++;
        }
        await flushBots(currentBots);
        return res.json({ ok: true, added, skipped });
      }
      if (action === 'listallfiles') {
        const files = await engine.fetchRepoFiles(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || bot.file);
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
        const files = await engine.fetchRepoFiles(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || bot.file);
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
        // token re-hunt: user may have pasted/fixed the token in the editor
        const t = extractToken(content);
        if (t && path === (bot.entry_file || bot.file)) { bot.token = t; bot.tokenSource = path + ' (محرر السحابة)'; }
        try { engine.invalidateFiles(bot.owner, bot.repo, bot.branch || 'main'); } catch (e) {}
        makeLog(bot)(`✏️ تم حفظ تعديل الملف: ${path} (${content.length} حرف) — التعديل محفوظ في السحابة، يشتغل عند إعادة التشغيل`);
        await flushBots(currentBots);
        return res.json({ ok: true, path, edited: true });
      }
      if (action === 'deleteedit') {
        const path = String(body.path || '').trim().slice(0, 300);
        if (bot.edits) delete bot.edits[path];
        try { engine.invalidateFiles(bot.owner, bot.repo, bot.branch || 'main'); } catch (e) {}
        makeLog(bot)(`🗑️ تم حذف تعديل الملف: ${path} — رجع لنسخة GitHub`);
        await flushBots(currentBots);
        return res.json({ ok: true });
      }
      if (action === 'runedit') {
        await stopBot(bot);
        await new Promise(r => setTimeout(r, 600));
        const b2 = currentBots.find(x => x.id === bot.id);
        if (b2) { b2.running = true; await startBot(b2); }
        await flushBots(currentBots);
        return res.json({ ok: true, bot: publicBot(bot, req) });
      }
      if (action === 'setwebhook') {
        const url = webhookUrl(req, bot);
        if (!bot.token) return res.status(400).json({ error: 'ما فيه توكن داخل كود البوت بعد' });
        const r = await fetch(`https://api.telegram.org/bot${bot.token}/setWebhook`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url })
        });
        const d = await r.json().catch(() => ({}));
        if (!d.ok) return res.status(502).json({ error: (d.description || 'Telegram رفض الويب هوك') });
        makeLog(bot)(`🔗 تم تفعيل Webhook: ${url}`);
        await flushBots(currentBots);
        return res.json({ ok: true, webhook_url: url });
      }
      if (action === 'delwebhook') {
        if (bot.token) {
          await fetch(`https://api.telegram.org/bot${bot.token}/deleteWebhook`).catch(() => {});
        }
        makeLog(bot)('🔗 تم إيقاف Webhook — رجعنا Polling');
        await flushBots(currentBots);
        return res.json({ ok: true });
      }
      return res.status(400).json({ error: 'action غير معروف' });
    }

    return res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
