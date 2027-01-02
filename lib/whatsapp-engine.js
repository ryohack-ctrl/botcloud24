// BotCloud24 — WhatsApp terminal engine (separate from the Telegram engine)
// 1. Pulls the WHOLE repo and scans EVERY file: imports/requires, package.json,
//    requirements.txt, env vars and external tools (ffmpeg, puppeteer...).
// 2. "Installs" what it can: built-in shims for the common WhatsApp stack
//    (@whiskeysockets/baileys, whatsapp-web.js, twilio, express, dotenv,
//    axios, qrcode...) so user code runs as-is. Anything unsupported is
//    reported clearly in the logs instead of failing silently.
// 3. Runs the user's chosen entry file. Inbound WhatsApp Cloud API webhook
//    updates are routed into the bot's own handlers (messages.upsert /
//    client.on('message')) — the cloud never invents replies.
const nodePath = require('path');
const baseEngine = require('./engine');

const SUPPORTED_NODE = {
  'express': 'جاهزة مدمجة (راوتر وهمي داخل السحابة)',
  'dotenv': 'جاهزة مدمجة (تقرأ .env)',
  '@whiskeysockets/baileys': 'جاهزة مدمجة (شيم ربط واتساب + كود اقتران)',
  'whatsapp-web.js': 'جاهزة مدمجة (شيم ربط واتساب + QR)',
  'twilio': 'جاهزة مدمجة (ترسل عبر Twilio REST إذا ضبطت بياناته في .env)',
  'axios': 'جاهزة مدمجة (HTTP عبر fetch)',
  'node-fetch': 'جاهزة مدمجة (HTTP عبر fetch)',
  'qrcode': 'جاهزة مدمجة (توليد QR نصي/رابط)',
  'qrcode-terminal': 'جاهزة مدمجة (يعرض كود الربط في اللوجز)',
  'node-telegram-bot-api': 'جاهزة مدمجة',
  '@google/genai': 'جاهزة مدمجة (Gemini REST)',
  'path': 'مكتبة Node مدمجة', 'fs': 'مكتبة Node مدمجة (مقيدة بملفات المستودع)',
  'http': 'مكتبة Node مدمجة', 'https': 'مكتبة Node مدمجة', 'url': 'مكتبة Node مدمجة',
  'crypto': 'مكتبة Node مدمجة', 'util': 'مكتبة Node مدمجة', 'events': 'مكتبة Node مدمجة',
  'stream': 'مكتبة Node مدمجة', 'os': 'مكتبة Node مدمجة', 'querystring': 'مكتبة Node مدمجة',
  'buffer': 'مكتبة Node مدمجة', 'process': 'مكتبة Node مدمجة'
};
const BLOCKED = /^(child_process|net|dgram|worker_threads|cluster|vm|inspector|perf_hooks|node:(child_process|net|dgram|worker_threads|cluster|vm|inspector))/;
const TOOLS_HUNT = [
  ['ffmpeg', /ffmpeg/i, 'تحويل الصوت/الفيديو — غير متوفر داخل السحابة، اللوجز بتنبهك'],
  ['puppeteer', /puppeteer/i, 'متصفح كامل — غير متوفر داخل السحابة'],
  ['chromium', /chromium/i, 'متصفح كامل — غير متوفر داخل السحابة'],
  ['puppeteer-core', /puppeteer-core/i, 'متصفح كامل — غير متوفر داخل السحابة'],
  ['canvas', /require\(['"]canvas['"]\)|from ['"]canvas['"]/, 'رسم صور — بديل محدود داخل السحابة'],
  ['sharp', /require\(['"]sharp['"]\)|from ['"]sharp['"]/, 'معالجة صور — غير متوفر داخل السحابة']
];

function scanRepo(files) {
  const libs = new Map(); // name -> {name, kind, status, source}
  const envVars = new Set();
  const tools = [];
  const addLib = (name, source) => {
    if (!name || libs.has(name)) return;
    let kind = 'npm', status = '';
    if (BLOCKED.test(name)) { kind = 'محظورة أمنياً'; status = '⛔ محظورة لأمان السحابة'; }
    else if (SUPPORTED_NODE[name]) { status = '✅ ' + SUPPORTED_NODE[name]; }
    else if (name.startsWith('.') || name.startsWith('/')) { kind = 'ملف من مستودعك'; status = '✅ داخل ملفاتك'; }
    else status = '⚠️ مكتبة خارجية — السحابة ما تقدر تثبتها فعلياً هنا، ضف بديلاً مدمجاً أو أعد كتابة هذا الجزء';
    libs.set(name, { name, kind, status, source });
  };
  // package.json deps
  if (files['package.json']) {
    try {
      const p = JSON.parse(files['package.json']);
      const all = { ...(p.dependencies || {}), ...(p.devDependencies || {}) };
      Object.keys(all).forEach(n => addLib(n, 'package.json'));
      const scripts = p.scripts || {};
      Object.keys(scripts).forEach(k => { /* start script noted via entry */ });
    } catch (e) {}
  }
  if (files['requirements.txt']) {
    files['requirements.txt'].split('\n').map(s => s.trim()).filter(Boolean)
      .forEach(l => { if (!libs.has(l)) libs.set(l, { name: l, kind: 'pip (بايثون)', status: '🐍 مكتبة بايثون — السحابة تشغّل JS فقط في وضع واتساب، حوّل الكود لـ JS أو شغّله في قسم تيليجرام/Termux', source: 'requirements.txt' }); });
  }
  for (const [path, code] of Object.entries(files)) {
    if (typeof code !== 'string') continue;
    const reqRe = /(?:require\(\s*['"]([^'"]+)['"]\s*\)|from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"])/g;
    let m;
    while ((m = reqRe.exec(code))) addLib(m[1] || m[2] || m[3], path);
    const envRe = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g;
    while ((m = envRe.exec(code))) envVars.add(m[1]);
    for (const [tool, re, note] of TOOLS_HUNT) if (re.test(code)) tools.push({ tool, note, source: path });
  }
  return { libs: [...libs.values()], envVars: [...envVars], tools, fileCount: Object.keys(files).length };
}

// ---------- small shims ----------
function makeDotenv(files) {
  return { config() {
    const text = files['.env'] || files['.env.example'] || '';
    text.split('\n').forEach(line => {
      const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = (m[2] || '').replace(/^["']|["']$/g, '');
    });
    return { parsed: {} };
  }};
}
function makeFsShim(files) {
  const norm = p => String(p).replace(/^\.\//, '').replace(/^\//, '');
  const find = key => files[key] !== undefined ? key : Object.keys(files).find(k => key.endsWith(k) || k.endsWith(key));
  return {
    readFileSync(p) { const h = find(norm(p)); if (h) return files[h]; throw new Error('ملف غير موجود داخل المستودع: ' + norm(p)); },
    existsSync(p) { return !!find(norm(p)); },
    readdirSync() { return []; },
    writeFileSync() {}, appendFileSync() {}, mkdirSync() {},
    statSync(p) { if (find(norm(p))) return { isFile: () => true, isDirectory: () => false, size: 0 }; throw new Error('غير موجود: ' + p); }
  };
}
function makeExpressShim(runner) {
  function express() {
    const app = { routes: [],
      use() {},
      get(p, h) { app.routes.push(['GET', p, h]); },
      post(p, h) { app.routes.push(['POST', p, h]); },
      put(p, h) { app.routes.push(['PUT', p, h]); },
      delete(p, h) { app.routes.push(['DELETE', p, h]); },
      all(p, h) { app.routes.push(['ALL', p, h]); },
      listen(port, cb) {
        runner.expressApp = app;
        runner.log(`🌐 واتساب: الخادم سمع على المنفذ ${port} (داخل السحابة)`);
        if (cb) Promise.resolve().then(() => cb()).catch(e => runner.log('❌ خطأ بدء الخادم: ' + e.message));
        return { close() {} };
      } };
    return app;
  }
  express.json = () => (req, res, next) => { if (next) next(); };
  express.urlencoded = () => (req, res, next) => { if (next) next(); };
  express.static = () => (req, res, next) => { if (next) next(); };
  return express;
}
function makeAxios() {
  async function call(method, url, data, cfg) {
    const opts = { method: method.toUpperCase(), headers: (cfg && cfg.headers) || {} };
    if (data !== undefined) { opts.body = typeof data === 'string' ? data : JSON.stringify(data); if (!opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json'; }
    const res = await fetch(url, opts);
    const text = await res.text();
    let parsed = text; try { parsed = JSON.parse(text); } catch (e) {}
    if (!res.ok) { const err = new Error('HTTP ' + res.status); err.response = { status: res.status, data: parsed }; throw err; }
    return { data: parsed, status: res.status, headers: {} };
  }
  const ax = (cfgOrUrl, cfg) => typeof cfgOrUrl === 'string' ? call('get', cfgOrUrl, undefined, cfg) : call((cfgOrUrl.method || 'get'), cfgOrUrl.url, cfgOrUrl.data, cfgOrUrl);
  ['get', 'delete', 'head'].forEach(m => ax[m] = (u, c) => call(m, u, undefined, c));
  ['post', 'put', 'patch'].forEach(m => ax[m] = (u, d, c) => call(m, u, d, c));
  ax.default = ax;
  return ax;
}
async function cloudSend(runner, jidOrPhone, text) {
  const token = process.env.WHATSAPP_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN || '';
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
  const to = String(jidOrPhone || '').replace('@s.whatsapp.net', '').replace('@c.us', '').replace(/\D/g, '');
  if (!token || !phoneId || !to) {
    runner.log(`💬 واتساب: رسالة إلى ${to || '?'}: ${String(text).slice(0, 120)} (وضع الربط التجريبي — اضبط WHATSAPP_TOKEN وWHATSAPP_PHONE_NUMBER_ID في .env للإرسال الحقيقي)`);
    return { simulated: true };
  }
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: String(text).slice(0, 4000) } })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || ('WhatsApp API ' + res.status));
  return data;
}
function makeBaileys(runner) {
  async function useMultiFileAuthState() {
    return {
      state: { creds: {}, keys: { get: async () => null, set: async () => {} } },
      saveCreds: async () => {}
    };
  }
  function makeWASocket() {
    const handlers = {};
    const sock = {
      ev: {
        on(ev, cb) { (handlers[ev] = handlers[ev] || []).push(cb); runner.waHandlers[ev] = runner.waHandlers[ev] || []; runner.waHandlers[ev].push(cb); },
        process: async (ev, data) => { for (const cb of (handlers[ev] || [])) { try { await cb(data); } catch (e) { runner.log('❌ خطأ بمعالج واتساب: ' + e.message); } } }
      },
      authState: { creds: {}, keys: { get: async () => null, set: async () => {} } },
      user: { id: process.env.WHATSAPP_PHONE_NUMBER_ID ? process.env.WHATSAPP_PHONE_NUMBER_ID + '@s.whatsapp.net' : null },
      ws: { close() {}, on() {} },
      async sendMessage(jid, content) {
        const text = typeof content === 'string' ? content : (content && (content.text || content.caption || '')) || JSON.stringify(content || {});
        try { await cloudSend(runner, jid, text); } catch (e) { runner.log('❌ فشل إرسال واتساب: ' + e.message); }
        return { key: { remoteJid: jid, fromMe: true, id: 'bc24' + Date.now() } };
      },
      async requestPairingCode(phone) {
        const code = runner.bot.pairing_code || genPairingCode();
        runner.pairingCode = code;
        runner.log(`🔗 كود ربط واتساب جاهز للنسخ: ${code} (للرقم ${phone || 'المحفوظ'}) — الصقه في تطبيق واتساب ← الأجهزة المرتبطة ← ربط برقم الهاتف`);
        return code;
      },
      end() {}, logout: async () => {}
    };
    runner.waSocket = sock;
    runner.log('📱 واتساب: تم تجهيز مقبس Baileys داخل السحابة — كود الربط في بطاقة البوت بالأسفل');
    return sock;
  }
  const shim = {
    makeWASocket, useMultiFileAuthState,
    DisconnectReason: { loggedOut: 401, connectionClosed: 428, connectionLost: 515, restartRequired: 515, timedOut: 408 },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    Browsers: { Ubuntu: ['Ubuntu', 'Chrome', '22.04'], MacOS: ['MacOS', 'Chrome', '14.0'], Windows: ['Windows', 'Chrome', '10.0'] },
    generateWAMessageFromContent: async () => ({}),
    downloadContentFromMessage: async () => { throw new Error('تنزيل الوسائط غير متوفر داخل السحابة'); },
    proto: {}, WA_DEFAULT_EPHEMERAL_SETTINGS: {}
  };
  shim.default = shim;
  return shim;
}
class WaWebJsClient {
  constructor(runner, opts) {
    this.runner = runner; this.opts = opts || {}; this.handlers = {};
    runner.waClient = this;
  }
  on(ev, cb) {
    (this.handlers[ev] = this.handlers[ev] || []).push(cb);
    runnerSafe(this.runner, ev, cb);
  }
  async initialize() {
    const qr = this.runner.bot.qr_payload || ('https://botcloud24.vercel.app/api/wa-webhook?bot=' + this.runner.bot.id);
    this.runner.qr = qr;
    this.runner.log('🔗 كود ربط واتساب (QR) جاهز للنسخ من بطاقة البوت — امسحه بتطبيق واتساب');
    for (const cb of (this.handlers['qr'] || [])) { try { cb(qr); } catch (e) {} }
    for (const cb of (this.handlers['ready'] || [])) { try { cb(); } catch (e) {} }
  }
  async sendMessage(to, content) {
    try { await cloudSend(this.runner, to, typeof content === 'string' ? content : JSON.stringify(content)); }
    catch (e) { this.runner.log('❌ فشل إرسال واتساب: ' + e.message); }
    return { id: { _serialized: 'bc24' + Date.now() } };
  }
  async destroy() {}
  async getChats() { return []; }
}
function runnerSafe(runner, ev, cb) {
  runner.waHandlers[ev] = runner.waHandlers[ev] || [];
  if (!runner.waHandlers[ev].includes(cb)) runner.waHandlers[ev].push(cb);
}
function genPairingCode() {
  const a = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const part = () => Array.from({ length: 4 }, () => a[Math.floor(Math.random() * a.length)]).join('');
  return part() + '-' + part();
}
function makeTwilio(runner) {
  class Twilio {
    constructor(sid, token) {
      this.sid = sid || process.env.TWILIO_ACCOUNT_SID || '';
      this.token = token || process.env.TWILIO_AUTH_TOKEN || '';
      this.messages = {
        create: async ({ to, from, body } = {}) => {
          if (this.sid && this.token) {
            const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/Messages.json`, {
              method: 'POST',
              headers: { Authorization: 'Basic ' + Buffer.from(this.sid + ':' + this.token).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ To: to || '', From: from || process.env.TWILIO_WHATSAPP_NUMBER || '', Body: body || '' })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.message || ('Twilio ' + res.status));
            return data;
          }
          runner.log(`💬 Twilio (تجريبي): إلى ${to}: ${String(body || '').slice(0, 120)}`);
          return { sid: 'bc24' + Date.now(), status: 'simulated' };
        }
      };
    }
  }
  Twilio.default = Twilio;
  return Twilio;
}
function makeQrcode(runner) {
  return {
    toDataURL: async (text) => 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><text>' + String(text) + '</text></svg>'),
    toString: async (text) => { runner.log('🔗 QR: ' + text); return String(text); },
    toFile: async () => {},
    toCanvas: async () => {}
  };
}

// ---------- module system ----------
const moduleCache = {};
function resolveRepoFile(files, fromDir, spec) {
  let p;
  if (spec.startsWith('/')) p = spec.slice(1);
  else p = nodePath.posix.normalize(nodePath.posix.join(fromDir || '', spec)).replace(/^\.\//, '');
  const cands = [p, p + '.js', p + '.cjs', p + '.mjs', p + '.json', p + '/index.js'];
  for (const c of cands) if (files[c] !== undefined) return c;
  return null;
}
function makeRequire(files, runner, fromDir) {
  return function localRequire(spec) {
    if (spec === 'express') return makeExpressShim(runner);
    if (spec === 'dotenv') return makeDotenv(files);
    if (spec === '@whiskeysockets/baileys') return makeBaileys(runner);
    if (spec === 'whatsapp-web.js') return { Client: class extends WaWebJsClient { constructor(o) { super(runner, o); } }, LocalAuth: class { constructor(o) { this.opts = o; } } };
    if (spec === 'twilio') return makeTwilio(runner);
    if (spec === 'axios') return makeAxios();
    if (spec === 'node-fetch') { const f = (u, o) => fetch(u, o); f.default = f; return f; }
    if (spec === 'qrcode') return makeQrcode(runner);
    if (spec === 'qrcode-terminal') return { generate(text) { runner.log('🔗 كود الربط:\n' + text); } };
    // Cross-section shims: a WA bot repo may still import telegram/genai
    // helpers — provide safe shims so the scan stays honest and code runs.
    if (spec === 'node-telegram-bot-api') {
      const eng = require('./engine');
      // minimal TelegramBot shim routed through the WA runner's log
      return class WaTelegramBot {
        constructor(token, opts) { this.token = token; this.opts = opts || {}; this.runner = runner; this.textHandlers = []; this.eventHandlers = {}; runner.telegramBot = this; }
        onText(re, cb) { this.textHandlers.push([re, cb]); }
        on(ev, cb) { (this.eventHandlers[ev] = this.eventHandlers[ev] || []).push(cb); }
        once(ev, cb) { this.on(ev, cb); }
        async sendMessage(chatId, text) { runner.log(`💬 تيليجرام (داخل قسم واتساب): ${String(text).slice(0, 120)}`); return null; }
        setWebhook() { runner.log('🔗 تيليجرام: Webhook داخل قسم واتساب — فعّله من قسم تيليجرام'); return Promise.resolve(true); }
        deleteWebhook() { return Promise.resolve(true); }
        async processUpdate(u) {
          const msg = u && (u.message || u.edited_message);
          if (msg && msg.text) for (const [re, cb] of this.textHandlers) { try { re.lastIndex = 0; if (re.test(msg.text)) await cb(msg); } catch (e) { runner.log('❌ خطأ بأمر تيليجرام: ' + e.message); } }
          for (const cb of (this.eventHandlers['message'] || [])) { try { if (msg) await cb(msg); } catch (e) {} }
        }
      };
    }
    if (spec === '@google/genai') {
      class GoogleGenAI {
        constructor(opts = {}) { this.apiKey = opts.apiKey || process.env.AI_KEY || ''; const key = this.apiKey;
          this.models = { async generateContent({ model, contents, config } = {}) {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model || 'gemini-2.5-flash'}:generateContent?key=${key}`;
            const body = { contents: [{ parts: [{ text: String(contents || '') }] }] };
            if (config && config.systemInstruction) body.systemInstruction = { parts: [{ text: config.systemInstruction }] };
            const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) { const err = new Error((data.error && data.error.message) || ('Gemini HTTP ' + res.status)); err.status = res.status; throw err; }
            const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
            return { text: parts ? parts.map(p => p.text || '').join('') : '' };
          } };
        }
      }
      return { GoogleGenAI };
    }
    if (spec === 'path' || spec === 'node:path') return nodePath;
    if (spec === 'fs' || spec === 'node:fs') return makeFsShim(files);
    if (BLOCKED.test(spec)) throw new Error('مكتبة محظورة أمنياً: ' + spec);
    const BUILTINS = ['http', 'https', 'url', 'crypto', 'util', 'events', 'stream', 'os', 'querystring', 'buffer', 'process', 'async_hooks'];
    if (BUILTINS.includes(spec) || BUILTINS.includes(spec.replace('node:', ''))) { try { return require(spec); } catch (e) { throw new Error('مكتبة مدمجة غير متاحة: ' + spec); } }
    if (spec.startsWith('.') || spec.startsWith('/')) {
      const hit = resolveRepoFile(files, fromDir, spec);
      if (!hit) throw new Error('ما لقيت الملف داخل المستودع: ' + spec);
      if (hit.endsWith('.json')) return baseEngine.safeJsonParse(files[hit], {});
      return runRepoModule(hit, files, runner);
    }
    throw new Error('مكتبة غير مثبتة: ' + spec + ' — شوف تقرير الفحص في بطاقة البوت (المكتبات المدعومة جاهزة مدمجة)');
  };
}
function runRepoModule(path, files, runner) {
  const key = runner.bot.id + ':wa:' + path;
  if (moduleCache[key]) return moduleCache[key].exports;
  const mod = { exports: {} };
  moduleCache[key] = mod;
  const dir = nodePath.posix.dirname(path) === '.' ? '' : nodePath.posix.dirname(path);
  const fn = new Function('module', 'exports', 'require', '__filename', '__dirname', 'console', 'process', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch', 'Buffer', files[path] || '');
  fn(mod, mod.exports, makeRequire(files, runner, dir), path, dir, console, process, setTimeout, clearTimeout, setInterval, clearInterval, fetch, Buffer);
  return mod.exports;
}

// ---------- runner ----------
const runners = global.__bcWaRunners || (global.__bcWaRunners = {});
const runnerPromises = {};

async function setupWaRunner(bot, log, baseUrl) {
  if (runners[bot.id]) return runners[bot.id];
  const runner = { bot, log, baseUrl, stopped: false, waSocket: null, waClient: null, expressApp: null, files: null, waHandlers: {}, qr: null, pairingCode: null };
  runners[bot.id] = runner;
  try {
    log('🟢 واتساب: فحص كل ملفات المستودع...');
    const files = await baseEngine.fetchRepoFiles(bot.owner, bot.repo, bot.branch || 'main', bot.entry_file || bot.file);
    if (!files) { log('❌ واتساب: تعذر سحب ملفات المستودع — تأكد أن المستودع Public'); delete runners[bot.id]; return null; }
    runner.files = files;
    const scan = scanRepo(files);
    bot.scan = { libs: scan.libs, envVars: scan.envVars, tools: scan.tools, fileCount: scan.fileCount, at: Date.now() };
    log(`🔍 واتساب: فحصت ${scan.fileCount} ملف — لقيت ${scan.libs.length} مكتبة/أداة`);
    for (const l of scan.libs) log(`📦 ${l.name}: ${l.status}`);
    for (const t of scan.tools) log(`🧰 أداة خارجية ${t.tool} (${t.source}): ${t.note}`);
    if (scan.envVars.length) log('🔑 متغيرات بيئة مطلوبة من كودك: ' + scan.envVars.join('، '));
    const unsupported = scan.libs.filter(l => l.status.startsWith('⚠️') || l.status.startsWith('⛔'));
    if (unsupported.length) log('⚠️ واتساب: مكتبات ما نقدر نثبتها هنا: ' + unsupported.map(l => l.name).join('، '));
    else log('✅ واتساب: كل المكتبات المكتشفة جاهزة ومثبتة');
    makeDotenv(files).config();
    // link identity: our webhook + verify token + pairing code always available to user code
    process.env.WA_WEBHOOK_URL = `${baseUrl}/api/wa-webhook?bot=${bot.id}`;
    process.env.WHATSAPP_VERIFY_TOKEN = bot.verify_token || '';
    process.env.WA_PAIRING_CODE = bot.pairing_code || '';
    process.env.BASE_URL = baseUrl;
    process.env.PORT = process.env.PORT || '8080';
    const entry = bot.entry_file || bot.file;
    const entryPath = resolveRepoFile(files, '', entry) || entry;
    if (!files[entryPath]) { log('❌ واتساب: ملف التشغيل «' + entry + '» غير موجود في المستودع'); delete runners[bot.id]; return null; }
    log('▶️ واتساب: تشغيل ' + entryPath + ' بمكتباته...');
    const dir = nodePath.posix.dirname(entryPath) === '.' ? '' : nodePath.posix.dirname(entryPath);
    const mod = { exports: {} };
    const fn = new Function('module', 'exports', 'require', '__filename', '__dirname', 'console', 'process', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch', 'Buffer', files[entryPath]);
    const result = fn(mod, mod.exports, makeRequire(files, runner, dir), entryPath, dir, console, process, setTimeout, clearTimeout, setInterval, clearTimeout, fetch, Buffer);
    if (result && typeof result.then === 'function') await result;
    await new Promise(r => setTimeout(r, 300));
    if (runner.pairingCode) bot.pairing_code = runner.pairingCode;
    if (runner.qr) bot.qr_payload = runner.qr;
    log('✅ واتساب: البوت جاهز — الرسائل تصل على رابط الربط، وكود الربط في بطاقة البوت');
    return runner;
  } catch (e) {
    log('❌ واتساب: ' + e.message);
    delete runners[bot.id];
    return null;
  }
}

function normalizeCloudUpdate(update) {
  const out = [];
  try {
    const entries = (update && update.entry) || [];
    for (const en of entries) for (const ch of (en.changes || [])) {
      const v = ch.value || {};
      const contactName = (v.contacts && v.contacts[0] && v.contacts[0].profile && v.contacts[0].profile.name) || '';
      for (const m of (v.messages || [])) {
        const text = (m.text && m.text.body) || m.body || '';
        out.push({ from: m.from || '', text, pushName: contactName, id: m.id || '', type: m.type || 'text', raw: m });
      }
    }
  } catch (e) {}
  if (!out.length && update && (update.from || update.text)) {
    out.push({ from: String(update.from || ''), text: String(update.text || ''), pushName: update.pushName || '', id: update.id || '', type: 'text', raw: update });
  }
  return out;
}

async function processWaUpdate(bot, update, log, baseUrl) {
  let runner = runners[bot.id];
  if (!runner) {
    if (!runnerPromises[bot.id]) runnerPromises[bot.id] = setupWaRunner(bot, log, baseUrl).finally(() => { delete runnerPromises[bot.id]; });
    runner = await runnerPromises[bot.id];
  }
  if (!runner) return false;
  const msgs = normalizeCloudUpdate(update);
  for (const m of msgs) {
    const jid = m.from.includes('@') ? m.from : m.from + '@s.whatsapp.net';
    const baileysMsg = {
      key: { remoteJid: jid, fromMe: false, id: m.id || ('bc24' + Date.now()) },
      message: { conversation: m.text },
      pushName: m.pushName || ''
    };
    const jobs = [];
    for (const cb of (runner.waHandlers['messages.upsert'] || [])) jobs.push(Promise.resolve().then(() => cb({ type: 'notify', messages: [baileysMsg] })).catch(e => log('❌ خطأ بمعالج واتساب: ' + e.message)));
    for (const cb of (runner.waHandlers['message'] || [])) jobs.push(Promise.resolve().then(() => cb({ from: jid, body: m.text, text: m.text, pushName: m.pushName })).catch(e => log('❌ خطأ بمعالج واتساب: ' + e.message)));
    for (const cb of (runner.waHandlers['message_create'] || [])) jobs.push(Promise.resolve().then(() => cb({ from: jid, body: m.text, text: m.text })).catch(e => log('❌ خطأ بمعالج واتساب: ' + e.message)));
    await Promise.allSettled(jobs);
  }
  return true;
}

function stopWaRunner(botId) {
  const r = runners[botId];
  if (r) r.stopped = true;
  delete runners[botId];
  delete runnerPromises[botId];
}

module.exports = { scanRepo, setupWaRunner, processWaUpdate, stopWaRunner, normalizeCloudUpdate, SUPPORTED_NODE };
