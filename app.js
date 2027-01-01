// BotCloud24 (Telegram-from-GitHub) — mobile UI -> /api/bots
let bots = [];
// open log boxes survive auto-refresh (keyed by bot id)
const openLogs = new Set();
const logCache = {}; // id -> last lines shown

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}
function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
function toast(msg, ok = true) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.style.borderColor = ok ? 'var(--green)' : 'var(--red)';
  t.classList.add('show'); clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), 3600);
}
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const savedKey = localStorage.getItem('bc24_admin_key') || '';
  if (savedKey) headers['X-Admin-Key'] = savedKey;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('خطأ ' + res.status));
  return data;
}
// admin key box: load saved key + save button
try {
  const saved = localStorage.getItem('bc24_admin_key') || '';
  const keyInput = document.getElementById('fAdminKey');
  if (keyInput && saved) keyInput.value = saved;
  const saveBtn = document.getElementById('btnSaveKey');
  if (saveBtn) saveBtn.addEventListener('click', () => {
    const v = (keyInput.value || '').trim();
    if (v) localStorage.setItem('bc24_admin_key', v); else localStorage.removeItem('bc24_admin_key');
    toast(v ? '✅ تم حفظ مفتاح الإدارة في هذا الجوال' : '✅ تم مسح المفتاح');
  });
} catch (e) {}

function render() {
  document.getElementById('botsList').innerHTML = bots.map(b => `
    <article class="bot ${b.running ? 'running' : ''}">
      <div class="bot-top">
        <div class="bic">✈️</div>
        <div style="flex:1">
          <h4>${esc(b.name)} <span class="tag ${b.running ? 'on' : 'off'}">${b.running ? '● يعمل' : '● متوقف'}</span></h4>
          <div class="meta">🐙 ${esc(b.repo || '')} ${b.file ? '• 📄 ' + esc(b.file) : ''}</div>
        </div>
      </div>
      <div class="bot-stats">
        <span>⏱️ تشغيل <b>${fmt(b.uptime_sec)}</b></span>
        <span>🔑 التوكن <b>${b.has_token ? 'وجدته في الكود ✓' : 'غير موجود ✗'}</b>${b.token_source ? ` <small style="color:var(--muted)">(${esc(b.token_source)})</small>` : ''}</span>
        ${b.restarts ? `<span>🔄 إعادة تشغيل <b>${b.restarts}</b></span>` : ''}
      </div>
      <div class="bot-actions">
        ${b.running
          ? `<button class="abtn stop" onclick="stopBot('${b.id}')">⏸️ إيقاف</button>`
          : `<button class="abtn start" onclick="startBot('${b.id}')">▶️ تشغيل 24 ساعة</button>`}
        <button class="abtn log" onclick="toggleLogs('${b.id}')">📜 اللوجز</button>
        <button class="abtn del" onclick="deleteBot('${b.id}')">🗑️ حذف</button>
      </div>
      ${b.needs_link ? `<div class="whbox">
        <div class="whlabel">🔗 رابط البوت الحقيقي (Webhook) — ثابت للأبد، مثل ngrok</div>
        <div class="whrow">
          <input class="whurl" readonly value="${esc(b.webhook_url || '')}" dir="ltr">
          <button class="abtn log" onclick="copyWh('${b.id}')">📋 نسخ</button>
        </div>
        <div class="whrow">
          <button class="abtn start" onclick="setWebhook('${b.id}')">🔗 تفعيل Webhook في تيليجرام</button>
          <button class="abtn stop" onclick="delWebhook('${b.id}')">إيقاف Webhook</button>
        </div>
      </div>` : ''}
      <div class="logs ${openLogs.has(b.id) ? '' : 'hidden'}" id="logs-${b.id}">${esc((logCache[b.id] || []).join('\n') || 'جارٍ تحميل اللوجز...')}</div>
    </article>`).join('');
  document.getElementById('emptyState').classList.toggle('hidden', bots.length > 0);
  document.getElementById('botCount').textContent = bots.length ? `(${bots.length})` : '';
}

async function loadLogs(id) {
  const d = await api(`/api/bots?id=${id}`);
  const lines = (d.bot && d.bot.logs) || [];
  logCache[id] = lines.slice().reverse();
  const box = document.getElementById('logs-' + id);
  if (box && openLogs.has(id)) box.textContent = logCache[id].length ? logCache[id].join('\n') : 'لا توجد لوجز بعد — شغّل البوت.';
}
window.toggleLogs = async function (id) {
  if (openLogs.has(id)) { openLogs.delete(id); const box = document.getElementById('logs-' + id); if (box) box.classList.add('hidden'); return; }
  openLogs.add(id);
  const box = document.getElementById('logs-' + id);
  if (box) { box.classList.remove('hidden'); if (logCache[id]) box.textContent = logCache[id].join('\n'); }
  try { await loadLogs(id); } catch (e) { const b2 = document.getElementById('logs-' + id); if (b2) b2.textContent = 'خطأ: ' + e.message; }
};
window.startBot = async function (id) {
  try { await api('/api/bots', { method: 'POST', body: JSON.stringify({ action: 'start', id }) }); toast('✅ تم تشغيل البوت 24 ساعة'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refresh();
};
window.stopBot = async function (id) {
  try { await api('/api/bots', { method: 'POST', body: JSON.stringify({ action: 'stop', id }) }); toast('⏸️ تم إيقاف البوت'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refresh();
};
window.deleteBot = async function (id) {
  if (!confirm('حذف البوت من السحابة؟ (ملفاته على GitHub ما تتأثر)')) return;
  try { await api('/api/bots', { method: 'POST', body: JSON.stringify({ action: 'delete', id }) }); toast('🗑️ تم حذف البوت من السحابة'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refresh();
};

window.copyWh = async function (id) {
  const b = bots.find(x => x.id === id);
  if (!b || !b.webhook_url) return;
  try { await navigator.clipboard.writeText(b.webhook_url); toast('📋 تم نسخ الرابط الحقيقي'); }
  catch (e) { prompt('انسخ الرابط:', b.webhook_url); }
};
window.setWebhook = async function (id) {
  try {
    const d = await api('/api/bots', { method: 'POST', body: JSON.stringify({ action: 'setwebhook', id }) });
    toast('🔗 تم تفعيل Webhook — تيليجرام يرسل التحديثات على رابطك الآن');
  } catch (e) { toast('❌ ' + e.message, false); }
  refresh();
};
window.delWebhook = async function (id) {
  try { await api('/api/bots', { method: 'POST', body: JSON.stringify({ action: 'delwebhook', id }) }); toast('🔗 تم إيقاف Webhook'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refresh();
};

async function refresh() {
  try { const d = await api('/api/bots'); bots = d.bots || []; render(); renderDb(d); }
  catch (e) { /* keep last state */ }
  // refresh open log boxes in place (they stay visible and up to date)
  for (const id of openLogs) { try { await loadLogs(id); } catch (e) {} }
}

function renderDb(d) {
  const bar = document.getElementById('dbBar');
  if (!bar) return;
  if (d && d.storage === 'vercel-kv') {
    bar.className = 'dbbar ok';
    bar.textContent = '🗄️ قاعدة البيانات مفعّلة ✓ — بوتاتك محفوظة دائماً على Vercel KV';
  } else {
    bar.className = 'dbbar warn';
    bar.textContent = '⚠️ قاعدة البيانات غير مفعّلة — البوتات مؤقتة وقد تختفي. فعّل Vercel KV من لوحة Vercel (Storage)';
  }
}

document.getElementById('btnListFiles').addEventListener('click', async () => {
  const repo = document.getElementById('fRepo').value.trim();
  if (!repo) { toast('❌ الصق رابط مستودع GitHub أولاً', false); return; }
  const btn = document.getElementById('btnListFiles');
  btn.disabled = true; btn.textContent = '⏳ جارٍ جلب ملفات المستودع...';
  try {
    const d = await api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({ action: 'listfiles', repo, branch: document.getElementById('fBranch').value.trim() || 'main' })
    });
    const sel = document.getElementById('fEntryFile');
    sel.innerHTML = '';
    if (!d.files || !d.files.length) {
      toast('❌ ما لقيت ملفات تشغيل (.py/.js) في هذا المستودع', false);
    } else {
      d.files.forEach((f, i) => {
        const o = document.createElement('option');
        o.value = f.path;
        o.textContent = f.path + (f.suggested ? ' ⭐ مقترح' : '');
        if (f.suggested || i === 0) o.selected = true;
        sel.appendChild(o);
      });
      sel.classList.remove('hidden');
      const suggested = d.files.find(f => f.suggested);
      toast('✅ اختر ملف التشغيل الرئيسي من القائمة — المقترح: ' + (suggested ? suggested.path : d.files[0].path));
    }
  } catch (err) { toast('❌ ' + err.message, false); }
  btn.disabled = false; btn.textContent = '🔍 جلب ملفات المستودع';
});
document.getElementById('fEntryFile').addEventListener('change', e => {
  document.getElementById('fEntryFileManual').value = e.target.value;
});

document.getElementById('addForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = document.getElementById('submitBtn');
  btn.disabled = true; btn.textContent = '⏳ جارٍ السحب من GitHub...';
  try {
    await api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        action: 'create',
        name: document.getElementById('fName').value.trim(),
        repo: document.getElementById('fRepo').value.trim(),
        branch: document.getElementById('fBranch').value.trim() || 'main',
        entry_file: document.getElementById('fEntryFileManual').value.trim() || document.getElementById('fEntryFile').value || '',
        needs_link: document.getElementById('fNeedsLink').checked
      })
    });
    toast('🚀 تم سحب البوت من GitHub وتشغيله!');
    e.target.reset();
    document.getElementById('fEntryFile').classList.add('hidden');
  } catch (err) { toast('❌ ' + err.message, false); }
  btn.disabled = false; btn.textContent = '☁️ سحب من GitHub وتشغيل 24 ساعة';
  refresh();
});

setInterval(refresh, 5000);
refresh();
