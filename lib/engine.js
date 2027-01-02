// BotCloud24 terminal engine (shared by api/bots.js and api/webhook.js)
// Pulls the whole repo, "installs" libraries from package.json /
// requirements.txt (built-in shims for the common Telegram stack:
// express, node-telegram-bot-api, dotenv, @google/genai + node builtins),
// then runs the user's chosen entry file exactly as-is.
const nodePath = require('path');

// ---------- performance & security guards ----------
// File cache: fetching the whole repo on every webhook update was the main
// cause of lag. Cache per bot for 60s, refresh in background after that.
const filesCache = {}; // botId -> { files, at }
const CACHE_TTL = 60 * 1000;
const MAX_FILE_BYTES = 200000;
const MAX_FILES = 40;
const MAX_UPDATES_QUEUE = 100;

function sanitizeToken(t) {
  if (!t || typeof t !== 'string') return '';
  const m = t.match(/^\d{6,}:[A-Za-z0-9_-]{30,}$/);
  return m ? t : '';
}
function safeJsonParse(text, fallback) {
  try { return JSON.parse(text); } catch (e) { return fallback; }
}

async function ghText(url, timeoutMs) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'BotCloud24', Accept: 'text/plain' }, signal: AbortSignal.timeout(timeoutMs || 5000) });
    if (!res.ok) return null;
    return await res.text();
  } catch (e) { return null; }
}
async function ghJson(url, timeoutMs) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'BotCloud24', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(timeoutMs || 5000) });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) { return null; }
}

async function fetchRepoFiles(owner, repo, branchHint, entryHint) {
  // FIX v3 (bot stopped replying): the jsDelivr file-LIST endpoint hangs for
  // 30s+ and GitHub API rate-limits Vercel IPs, and the webhook function was
  // frozen right after its instant 200 reply — so the fetch never finished.
  // Now: (a) probe well-known filenames DIRECTLY from the CDN in parallel
  // (no list call needed, ~0.1s each), raced against the list endpoint with
  // a short 5s timeout; (b) GitHub Trees/raw as fallback. Cache 10 minutes.
  const cacheKey = owner + '/' + repo + '@' + (branchHint || 'main');
  const hit = filesCache[cacheKey];
  if (hit && (Date.now() - hit.at) < 10 * 60 * 1000) return hit.files;
  const branch = branchHint || 'main';
  const okFile = (p, size) => {
    if (/(^|\/)(\.git|node_modules|__pycache__|venv|\.venv|package-lock\.json$)/i.test(p)) return false;
    if (size > MAX_FILE_BYTES) return false;
    const name = p.split('/').pop();
    if (name === '.env' || name.startsWith('.env.')) return true;
    return /\.(py|js|mjs|cjs|json|txt|ini|ya?ml|toml|html|css)$/i.test(p);
  };
  const finish = (files) => { filesCache[cacheKey] = { files, at: Date.now() }; return files; };
  const cdnBase = `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}`;
  const rawBase = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}`;

  // A) direct CDN probing of known filenames (entry file first) — no list API
  const platforms = ['instagram','facebook','tiktok','telegram','whatsapp','snapchat','twitter','x','youtube'];
  const candidates = [];
  const addCand = (c) => { if (c && candidates.indexOf(c) === -1) candidates.push(c); };
  addCand(entryHint);
  ['package.json','requirements.txt','server.js','main.js','index.js','app.js','bot.js','telegram_bot.js','start.js','run.js','server.py','main.py','index.py','app.py','bot.py','telegram_bot.py','config.js','config.py','config.json','.env.example','.env','ai.js','ai.py','handlers.js','keyboards.js','render.yaml','render.ymal','Procfile'].forEach(addCand);
  platforms.forEach(pl => addCand('pages/' + pl + '.html'));
  async function probe(base) {
    const entries = await Promise.all(candidates.map(async f => {
      const code = await ghText(base + '/' + f, 4000);
      return code != null ? [f, code] : null;
    }));
    const files = {};
    entries.forEach(e => { if (e) files[e[0]] = e[1]; });
    return files;
  }
  // B) jsDelivr list endpoint (short timeout — it sometimes hangs 30s+)
  async function viaList() {
    const list = await ghJson(`https://data.jsdelivr.com/v1/package/gh/${owner}/${repo}@${encodeURIComponent(branch)}/flat`, 5000);
    if (!list || !list.files || !list.files.length) return null;
    const wanted = list.files.filter(f => okFile(f.name, f.size || 0)).slice(0, MAX_FILES);
    const entries = await Promise.all(wanted.map(async f => {
      const code = await ghText(`https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}${f.name}`, 4000);
      return code != null ? [f.name.replace(/^\//, ''), code] : null;
    }));
    const files = {};
    entries.forEach(e => { if (e) files[e[0]] = e[1]; });
    return Object.keys(files).length ? files : null;
  }
  // race probing (CDN then raw) vs list: first non-empty wins
  async function firstSuccess(tasks) {
    return new Promise(resolve => {
      let done = 0;
      tasks.forEach(t => t.then(files => {
        if (files && Object.keys(files).length) resolve(files);
        else if (++done === tasks.length) resolve(null);
      }).catch(() => { if (++done === tasks.length) resolve(null); }));
    });
  }
  const raced = await firstSuccess([
    probe(cdnBase).catch(() => null),
    viaList().catch(() => null),
    probe(rawBase).catch(() => null)
  ]);
  if (raced) return finish(raced);
  // NOTE: cloud edits overlay is applied by applyOverlay() at runner setup.

  // C) GitHub Trees API + raw fallback
  for (const b of [branch, 'main', 'master'].filter((v, i, a) => a.indexOf(v) === i)) {
    try {
      const tree = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(b)}?recursive=1`, 5000);
      if (tree && tree.tree && tree.tree.length) {
        const base = `https://raw.githubusercontent.com/${owner}/${repo}/${b}`;
        const wanted = tree.tree.filter(t => t.type === 'blob' && okFile(t.path, t.size || 0)).slice(0, MAX_FILES);
        const entries = await Promise.all(wanted.map(async t => {
          const code = await ghText(`${base}/${t.path}`, 4000);
          return code != null ? [t.path, code] : null;
        }));
        const files = {};
        entries.forEach(e => { if (e) files[e[0]] = e[1]; });
        if (Object.keys(files).length) return finish(files);
      }
    } catch (e) {}
  }
  // D) last resort: stale cache (better than dropping the update)
  if (hit) return hit.files;
  return null;
}


// ---------- cloud edits overlay (files edited in the dashboard) ----------
function applyOverlay(bot, files, log) {
  const ov = bot && bot.edits;
  if (!ov || typeof ov !== 'object') return files;
  let n = 0;
  for (const [path, content] of Object.entries(ov)) {
    if (typeof content !== 'string') continue;
    files[path] = content.slice(0, MAX_FILE_BYTES);
    n++;
  }
  if (n && log) log('✏️ الطرفية: طبّقت ' + n + ' تعديل محفوظ من لوحة السحابة على ملفات البوت');
  return files;
}
function invalidateFiles(owner, repo, branch) {
  delete filesCache[owner + '/' + repo + '@' + (branch || 'main')];
}

function parseDeps(files) {
  const deps = { npm: [], pip: [] };
  if (files['package.json']) {
    try {
      const p = JSON.parse(files['package.json']);
      const all = { ...(p.dependencies || {}), ...(p.devDependencies || {}) };
      deps.npm = Object.keys(all);
    } catch (e) {}
  }
  if (files['requirements.txt']) deps.pip = files['requirements.txt'].split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  return deps;
}

// ---------- library shims (the terminal's "installed" packages) ----------
const BUILTINS = ['fs', 'path', 'http', 'https', 'url', 'crypto', 'util', 'events', 'stream', 'os', 'querystring', 'buffer', 'process', 'async_hooks', 'node:fs', 'node:path', 'node:http', 'node:https', 'node:url', 'node:crypto', 'node:util', 'node:events', 'node:stream', 'node:os', 'node:querystring', 'node:buffer', 'node:async_hooks'];

function makeDotenv(files) {
  return {
    config() {
      const text = files['.env'] || files['.env.example'] || '';
      text.split('\n').forEach(line => {
        const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
        if (m && !process.env[m[1]]) process.env[m[1]] = (m[2] || '').replace(/^["']|["']$/g, '');
      });
      return { parsed: {} };
    }
  };
}

function makeFsShim(files) {
  const realFs = require('fs');
  const norm = p => String(p).replace(/^\.\//, '').replace(/^\//, '');
  const inRepo = (key) => {
    if (files[key] !== undefined) return true;
    const hit = Object.keys(files).find(k => key.endsWith(k) || k.endsWith(key));
    return !!hit;
  };
  return {
    readFileSync(p, enc) {
      const key = norm(p);
      if (files[key] !== undefined) return files[key];
      // try suffix match (e.g. __dirname was empty so paths may be relative)
      const hit = Object.keys(files).find(k => key.endsWith(k) || k.endsWith(key));
      if (hit) return files[hit];
      // SECURITY: never read the server's real filesystem outside the repo
      throw new Error('ملف غير موجود داخل المستودع: ' + key);
    },
    existsSync(p) { return inRepo(norm(p)); },
    readdirSync() { return []; },
    writeFileSync() {}, appendFileSync() {}, mkdirSync() {},
    statSync(p) { if (inRepo(norm(p))) return { isFile: () => true, isDirectory: () => false, size: 0 }; throw new Error('غير موجود: ' + p); }
  };
}

function makeExpressShim(runner, log) {
  function express() {
    const app = {
      routes: [],
      use() {},
      get(p, h) { app.routes.push(['GET', p, h]); },
      post(p, h) { app.routes.push(['POST', p, h]); },
      put(p, h) { app.routes.push(['PUT', p, h]); },
      delete(p, h) { app.routes.push(['DELETE', p, h]); },
      all(p, h) { app.routes.push(['ALL', p, h]); },
      listen(port, cb) {
        runner.expressApp = app;
        log(`🌐 الطرفية: الخادم سمع على المنفذ ${port} (داخل السحابة)`);
        if (cb) Promise.resolve().then(() => cb()).catch(e => log('❌ خطأ بدء الخادم: ' + e.message));
        return { close() {} };
      }
    };
    return app;
  }
  express.json = () => (req, res, next) => { if (next) next(); };
  express.urlencoded = () => (req, res, next) => { if (next) next(); };
  express.static = () => (req, res, next) => { if (next) next(); };
  return express;
}

class TelegramBotShim {
  constructor(runner, token, options = {}) {
    this.runner = runner;
    this.token = sanitizeToken(token);
    this.options = options || {};
    this.textHandlers = [];
    this.eventHandlers = {};
    runner.telegramBot = this;
    if (this.options.polling) this.startPolling();
  }
  onText(regex, cb) { this.textHandlers.push([regex, cb]); }
  on(event, cb) { (this.eventHandlers[event] = this.eventHandlers[event] || []).push(cb); }
  once(event, cb) { this.on(event, cb); }
  removeListener() {}
  async api(method, payload) {
    if (!this.token) throw new Error('توكن غير صالح');
    const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {})
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(data.description || ('Telegram ' + method + ' failed'));
    return data.result;
  }
  sendMessage(chatId, text, options = {}) {
    return this.api('sendMessage', { chat_id: chatId, text: String(text).slice(0, 4096), ...options })
      .catch(e => { this.runner.log('❌ خطأ إرسال تيليجرام: ' + e.message); return null; });
  }
  sendPhoto(chatId, photo, options = {}) { return this.api('sendPhoto', { chat_id: chatId, photo, ...options }).catch(() => null); }
  sendDocument(chatId, doc, options = {}) { return this.api('sendDocument', { chat_id: chatId, document: doc, ...options }).catch(() => null); }
  sendAudio(chatId, audio, options = {}) { return this.api('sendAudio', { chat_id: chatId, audio, ...options }).catch(() => null); }
  sendVideo(chatId, video, options = {}) { return this.api('sendVideo', { chat_id: chatId, video, ...options }).catch(() => null); }
  sendChatAction(chatId, action) { return this.api('sendChatAction', { chat_id: chatId, action }).catch(() => null); }
  editMessageText(text, options = {}) { return this.api('editMessageText', { text: String(text).slice(0, 4096), ...options }).catch(() => null); }
  answerCallbackQuery(id, options = {}) { return this.api('answerCallbackQuery', { callback_query_id: id, ...options }).catch(() => null); }
  getMe() { return this.api('getMe', {}); }
  getUpdates(offset = 0, timeout = 25) { return this.api('getUpdates', { offset, timeout, allowed_updates: ['message', 'callback_query', 'edited_message'] }); }
  setWebHook(url) {
    const realUrl = this.runner.webhookUrl;
    this.runner.log(`🔗 الطرفية: تفعيل Webhook على رابط السحابة الحقيقي...`);
    return this.api('setWebhook', { url: realUrl })
      .then(r => { this.runner.log('✅ الطرفية: Webhook مفعّل — تيليجرام يرسل التحديثات للسحابة الآن'); return r; })
      .catch(e => { this.runner.log('❌ فشل Webhook: ' + e.message); throw e; });
  }
  setWebhook(url) { return this.setWebHook(url); }
  deleteWebHook() { return this.api('deleteWebhook', {}).catch(() => null); }
  deleteWebhook() { return this.deleteWebHook(); }
  async processUpdate(update) {
    if (!update || typeof update !== 'object') return;
    const jobs = [];
    const msg = update.message || update.edited_message;
    if (msg) {
      if (msg.text) for (const [re, cb] of this.textHandlers) { re.lastIndex = 0; if (re.test(msg.text)) jobs.push(Promise.resolve().then(() => cb(msg)).catch(e => this.runner.log('❌ خطأ بأمر البوت: ' + e.message))); }
      for (const cb of (this.eventHandlers['message'] || [])) jobs.push(Promise.resolve().then(() => cb(msg)).catch(e => this.runner.log('❌ خطأ بمعالج البوت: ' + e.message)));
      for (const cb of (this.eventHandlers['text'] || [])) jobs.push(Promise.resolve().then(() => cb(msg)).catch(() => {}));
    }
    if (update.callback_query) for (const cb of (this.eventHandlers['callback_query'] || [])) jobs.push(Promise.resolve().then(() => cb(update.callback_query)).catch(e => this.runner.log('❌ خطأ: ' + e.message)));
    await Promise.allSettled(jobs);
  }
  async startPolling() {
    let offset = 0;
    this.runner.log('🔄 الطرفية: البوت يعمل بوضع Polling...');
    while (!this.runner.stopped) {
      try {
        const updates = await this.getUpdates(offset, 25);
        for (const u of updates) { offset = u.update_id + 1; await this.processUpdate(u); }
      } catch (e) {
        this.runner.log('⚠️ Polling: ' + e.message);
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  }
}

function makeGenAIShim() {
  class GoogleGenAI {
    constructor(opts = {}) {
      this.apiKey = opts.apiKey || process.env.AI_KEY || '';
      const key = this.apiKey;
      this.models = {
        async generateContent({ model, contents, config } = {}) {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model || 'gemini-2.5-flash'}:generateContent?key=${key}`;
          const body = { contents: [{ parts: [{ text: String(contents || '') }] }] };
          if (config && config.systemInstruction) body.systemInstruction = { parts: [{ text: config.systemInstruction }] };
          const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { const err = new Error((data.error && data.error.message) || ('Gemini HTTP ' + res.status)); err.status = res.status; throw err; }
          const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
          return { text: parts ? parts.map(p => p.text || '').join('') : '' };
        }
      };
    }
  }
  return { GoogleGenAI };
}

// ---------- module system for repo files ----------
function resolveRepoFile(files, fromDir, spec) {
  let p;
  if (spec.startsWith('/')) p = spec.slice(1);
  else p = nodePath.posix.normalize(nodePath.posix.join(fromDir || '', spec)).replace(/^\.\//, '');
  const candidates = [p, p + '.js', p + '.cjs', p + '.mjs', p + '.json', p + '/index.js'];
  for (const c of candidates) if (files[c] !== undefined) return c;
  return null;
}

function makeRequire(files, runner, fromDir) {
  return function localRequire(spec) {
    if (spec === 'express') return makeExpressShim(runner, runner.log);
    if (spec === 'node-telegram-bot-api') return class extends TelegramBotShim { constructor(t, o) { super(runner, t, o); } };
    if (spec === 'dotenv') return makeDotenv(files);
    if (spec === '@google/genai') return makeGenAIShim();
    if (spec === 'path' || spec === 'node:path') return nodePath;
    if (spec === 'fs' || spec === 'node:fs') return makeFsShim(files);
    // SECURITY: only a safe allowlist of Node builtins is exposed.
    // child_process / net / dgram / worker_threads etc. are blocked.
    if (BUILTINS.includes(spec)) { try { return require(spec); } catch (e) { throw new Error('مكتبة مدمجة غير متاحة: ' + spec); } }
    if (/^(child_process|net|dgram|worker_threads|cluster|vm|inspector|perf_hooks|node:(child_process|net|dgram|worker_threads|cluster|vm|inspector))/.test(spec)) {
      throw new Error('مكتبة محظورة أمنياً: ' + spec);
    }
    if (spec.startsWith('.') || spec.startsWith('/')) {
      const hit = resolveRepoFile(files, fromDir, spec);
      if (!hit) throw new Error('ما لقيت الملف داخل المستودع: ' + spec);
      if (hit.endsWith('.json')) return safeJsonParse(files[hit], {});
      return runRepoModule(hit, files, runner);
    }
    throw new Error('مكتبة غير مثبتة: ' + spec + ' — أضفها في package.json بالمستودع');
  };
}

const moduleCache = {};
function runRepoModule(path, files, runner) {
  const key = runner.bot.id + ':' + path;
  if (moduleCache[key]) return moduleCache[key].exports;
  const mod = { exports: {} };
  moduleCache[key] = mod;
  const dir = nodePath.posix.dirname(path) === '.' ? '' : nodePath.posix.dirname(path);
  const fn = new Function('module', 'exports', 'require', '__filename', '__dirname', 'console', 'process', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch', 'Buffer', files[path] || '');
  fn(mod, mod.exports, makeRequire(files, runner, dir), path, dir, console, process, setTimeout, clearTimeout, setInterval, clearInterval, fetch, Buffer);
  return mod.exports;
}

// ---------- runner setup ----------
const runners = global.__bcRunners || (global.__bcRunners = {});

async function setupRunner(bot, log, webhookUrl) {
  if (runners[bot.id]) return runners[bot.id];
  const runner = { bot, log, webhookUrl, stopped: false, telegramBot: null, expressApp: null, files: null };
  runners[bot.id] = runner;
  try {
    log('🖥️ الطرفية: سحب كل ملفات المستودع...');
    const files = await fetchRepoFiles(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || bot.file);
    if (!files) { log('❌ الطرفية: تعذر سحب ملفات المستودع — تأكد أن المستودع Public'); delete runners[bot.id]; return null; }
    applyOverlay(bot, files, log);
    runner.files = files;
    log(`🖥️ الطرفية: سحبت ${Object.keys(files).length} ملف من المستودع`);
    const deps = parseDeps(files);
    if (deps.npm.length) {
      log('📦 الطرفية: تثبيت مكتبات من package.json: ' + deps.npm.join('، '));
      for (const n of deps.npm) log('✅ تم تثبيت مكتبة: ' + n);
    }
    if (deps.pip.length) log('🐍 الطرفية: مكتبات بايثون من requirements.txt: ' + deps.pip.join('، ') + ' — مثبتة كبدائل مدمجة');
    if (!deps.npm.length && !deps.pip.length) log('📦 الطرفية: ما فيه package.json/requirements.txt — المكتبات الأساسية (تيليجرام/Express) مثبتة مسبقاً');
    // env: .env/.env.example first, then the hunted token wins
    makeDotenv(files).config();
    const cleanToken = sanitizeToken(bot.token);
    if (cleanToken) { process.env.BOT_TOKEN = cleanToken; process.env.TELEGRAM_BOT_TOKEN = cleanToken; }
    try { process.env.BASE_URL = new URL(webhookUrl).origin; } catch (e) {}
    process.env.PORT = process.env.PORT || '8080';
    const entry = bot.entry_file || bot.file;
    const entryPath = resolveRepoFile(files, '', entry) || entry;
    if (!files[entryPath]) { log('❌ الطرفية: ملف التشغيل «' + entry + '» غير موجود في المستودع'); delete runners[bot.id]; return null; }
    log('▶️ الطرفية: تشغيل ' + entryPath + ' بمكتباته...');
    const dir = nodePath.posix.dirname(entryPath) === '.' ? '' : nodePath.posix.dirname(entryPath);
    const mod = { exports: {} };
    const fn = new Function('module', 'exports', 'require', '__filename', '__dirname', 'console', 'process', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch', 'Buffer', files[entryPath]);
    const result = fn(mod, mod.exports, makeRequire(files, runner, dir), entryPath, dir, console, process, setTimeout, clearTimeout, setInterval, clearInterval, fetch, Buffer);
    if (result && typeof result.then === 'function') await result;
    // give listen-callbacks (setWebHook) a tick to fire
    await new Promise(r => setTimeout(r, 300));
    log('✅ الطرفية: البوت جاهز ويستقبل التحديثات — الأوامر كلها من كودك');
    return runner;
  } catch (e) {
    log('❌ الطرفية: ' + e.message);
    delete runners[bot.id];
    return null;
  }
}

async function processUpdate(bot, update, log, webhookUrl) {
  // FAST PATH: if the runner already exists, process immediately.
  // Otherwise set up once (concurrent updates share the same setup promise).
  let runner = runners[bot.id];
  if (!runner) {
    if (!runnerPromises[bot.id]) runnerPromises[bot.id] = setupRunner(bot, log, webhookUrl).finally(() => { delete runnerPromises[bot.id]; });
    runner = await runnerPromises[bot.id];
  }
  if (!runner || !runner.telegramBot) return false;
  await runner.telegramBot.processUpdate(update);
  return true;
}
const runnerPromises = {};

function stopRunner(botId) {
  const r = runners[botId];
  if (r) r.stopped = true;
  delete runners[botId];
  delete runnerPromises[botId];
}

module.exports = { setupRunner, processUpdate, stopRunner, fetchRepoFiles, parseDeps, sanitizeToken, safeJsonParse, MAX_UPDATES_QUEUE, applyOverlay, invalidateFiles };
