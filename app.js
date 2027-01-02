// BotCloud24 (Telegram + WhatsApp from GitHub) — mobile UI -> /api/bots + /api/whatsapp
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


// ---------------- WhatsApp section (separate) ----------------
let waBots = [];
const waOpenLogs = new Set();
const waLogCache = {};
function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }

async function waApi(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const savedKey = localStorage.getItem('bc24_admin_key') || '';
  if (savedKey) headers['X-Admin-Key'] = savedKey;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('خطأ ' + res.status));
  return data;
}

function renderWa() {
  const list = document.getElementById('waBotsList');
  if (!list) return;
  list.innerHTML = waBots.map(b => {
    const p = b.pairing || {};
    const scanHtml = b.scan ? `<div class="scanbox">
      🔍 <b>فحص المستودع:</b> ${b.scan.fileCount || 0} ملف • ${(b.scan.libs || []).length} مكتبة<br>
      ${(b.scan.libs || []).map(l => `📦 ${esc(l.name)} — ${esc(l.status)}`).join('<br>')}
      ${(b.scan.tools || []).map(t => `<br>🧰 ${esc(t.tool)} (${esc(t.source)}): ${esc(t.note)}`).join('')}
      ${(b.scan.envVars && b.scan.envVars.length) ? '<br>🔑 متغيرات مطلوبة: ' + esc(b.scan.envVars.join('، ')) : ''}
    </div>` : '';
    return `
    <article class="bot ${b.running ? 'running' : ''}">
      <div class="bot-top">
        <div class="bic">🟢</div>
        <div style="flex:1">
          <h4>${esc(b.name)} <span class="tag wa-badge">${b.running ? '● يعمل' : '● متوقف'}</span></h4>
          <div class="meta">🐙 ${esc(b.repo || '')} ${b.file ? '• 📄 ' + esc(b.file) : ''}</div>
        </div>
      </div>
      <div class="bot-stats">
        <span>⏱️ تشغيل <b>${fmt(b.uptime_sec)}</b></span>
        ${b.restarts ? `<span>🔄 إعادة تشغيل <b>${b.restarts}</b></span>` : ''}
      </div>
      <div class="pairbox">
        <div class="pairlabel">🔗 كود ربط واتساب — جاهز للنسخ</div>
        <div class="paircode" dir="ltr">${esc(p.pairing_code || '——')}</div>
        <div class="whrow">
          <button class="abtn" style="border-color:rgba(37,211,102,.5);color:#25d366" onclick="copyWaPair('${b.id}')">📋 نسخ كود الربط</button>
          <button class="abtn" style="border-color:rgba(37,211,102,.5);color:#25d366" onclick="copyWaUrl('${b.id}')">🔗 نسخ رابط الربط</button>
        </div>
        <div class="pairlabel" style="margin-top:10px">🌐 رابط الربط (Webhook) — الصقه في Meta for Developers ← WhatsApp ← Webhook</div>
        <input class="whurl" readonly value="${escAttr(p.webhook_url || '')}" dir="ltr">
        <div class="pairlabel" style="margin-top:8px">🔑 Verify Token (نفس القيمة في Meta)</div>
        <div class="whrow">
          <input class="whurl" readonly value="${escAttr(p.verify_token || '')}" dir="ltr">
          <button class="abtn" onclick="copyWaVerify('${b.id}')">📋 نسخ</button>
        </div>
        <div class="pairlabel" style="margin-top:8px">📱 QR / رابط بديل للمسح</div>
        <div class="pairqr" dir="ltr">${esc(p.qr_payload || '')}</div>
        <p class="hint" style="margin-top:8px">الصق <b>كود الربط</b> في تطبيق واتساب ← الأجهزة المرتبطة ← ربط برقم الهاتف. وللإرسال الحقيقي حط في <code>.env</code> ملفات بوتك: <code>WHATSAPP_TOKEN</code> و<code>WHATSAPP_PHONE_NUMBER_ID</code>.</p>
      </div>
      ${scanHtml}
      <div class="bot-actions">
        ${b.running
          ? `<button class="abtn stop" onclick="stopWaBot('${b.id}')">⏸️ إيقاف</button>`
          : `<button class="abtn start" onclick="startWaBot('${b.id}')">▶️ تشغيل 24 ساعة</button>`}
        <button class="abtn log" onclick="toggleWaLogs('${b.id}')">📜 اللوجز</button>
        <button class="abtn" style="border-color:rgba(37,211,102,.5);color:#25d366" onclick="scanWaBot('${b.id}')">🔍 فحص الملفات</button>
        <button class="abtn del" onclick="deleteWaBot('${b.id}')">🗑️ حذف</button>
      </div>
      <div class="logs ${waOpenLogs.has(b.id) ? '' : 'hidden'}" id="walogs-${b.id}">${esc((waLogCache[b.id] || []).join('\n') || 'جارٍ تحميل اللوجز...')}</div>
    </article>`;
  }).join('');
  document.getElementById('waEmptyState').classList.toggle('hidden', waBots.length > 0);
  document.getElementById('waCount').textContent = waBots.length ? `(${waBots.length})` : '';
}

async function loadWaLogs(id) {
  const d = await waApi(`/api/whatsapp?id=${id}`);
  const lines = (d.bot && d.bot.logs) || [];
  waLogCache[id] = lines.slice().reverse();
  const box = document.getElementById('walogs-' + id);
  if (box && waOpenLogs.has(id)) box.textContent = waLogCache[id].length ? waLogCache[id].join('\n') : 'لا توجد لوجز بعد — شغّل البوت.';
}
window.toggleWaLogs = async function (id) {
  if (waOpenLogs.has(id)) { waOpenLogs.delete(id); const box = document.getElementById('walogs-' + id); if (box) box.classList.add('hidden'); return; }
  waOpenLogs.add(id);
  const box = document.getElementById('walogs-' + id);
  if (box) { box.classList.remove('hidden'); if (waLogCache[id]) box.textContent = waLogCache[id].join('\n'); }
  try { await loadWaLogs(id); } catch (e) { const b2 = document.getElementById('walogs-' + id); if (b2) b2.textContent = 'خطأ: ' + e.message; }
};
window.startWaBot = async function (id) {
  try { await waApi('/api/whatsapp', { method: 'POST', body: JSON.stringify({ action: 'start', id }) }); toast('🟢 تم تشغيل بوت واتساب'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refreshWa();
};
window.stopWaBot = async function (id) {
  try { await waApi('/api/whatsapp', { method: 'POST', body: JSON.stringify({ action: 'stop', id }) }); toast('⏸️ تم إيقاف بوت واتساب'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refreshWa();
};
window.deleteWaBot = async function (id) {
  if (!confirm('حذف بوت واتساب من السحابة؟ (ملفاته على GitHub ما تتأثر)')) return;
  try { await waApi('/api/whatsapp', { method: 'POST', body: JSON.stringify({ action: 'delete', id }) }); toast('🗑️ تم حذف بوت واتساب'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refreshWa();
};
window.scanWaBot = async function (id) {
  try { await waApi('/api/whatsapp', { method: 'POST', body: JSON.stringify({ action: 'scan', id }) }); toast('🔍 تم فحص المستودع — النتيجة في بطاقة البوت'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refreshWa();
};
async function copyText(t, okMsg) {
  try { await navigator.clipboard.writeText(t); toast(okMsg); }
  catch (e) { prompt('انسخ:', t); }
}
window.copyWaPair = async function (id) { const b = waBots.find(x => x.id === id); if (b && b.pairing) copyText(b.pairing.pairing_code || '', '📋 تم نسخ كود الربط'); };
window.copyWaUrl = async function (id) { const b = waBots.find(x => x.id === id); if (b && b.pairing) copyText(b.pairing.webhook_url || '', '🔗 تم نسخ رابط الربط'); };
window.copyWaVerify = async function (id) { const b = waBots.find(x => x.id === id); if (b && b.pairing) copyText(b.pairing.verify_token || '', '📋 تم نسخ Verify Token'); };

async function refreshWa() {
  try { const d = await waApi('/api/whatsapp'); waBots = d.bots || []; renderWa(); }
  catch (e) { /* keep last state */ }
  for (const id of waOpenLogs) { try { await loadWaLogs(id); } catch (e) {} }
}

const waListBtn = document.getElementById('btnWaListFiles');
if (waListBtn) waListBtn.addEventListener('click', async () => {
  const repo = document.getElementById('waRepo').value.trim();
  if (!repo) { toast('❌ الصق رابط مستودع GitHub أولاً', false); return; }
  const btn = document.getElementById('btnWaListFiles');
  btn.disabled = true; btn.textContent = '⏳ جارٍ جلب ملفات المستودع...';
  try {
    const d = await waApi('/api/whatsapp', {
      method: 'POST',
      body: JSON.stringify({ action: 'listfiles', repo, branch: document.getElementById('waBranch').value.trim() || 'main' })
    });
    const sel = document.getElementById('waEntryFile');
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
const waEntrySel = document.getElementById('waEntryFile');
if (waEntrySel) waEntrySel.addEventListener('change', e => {
  document.getElementById('waEntryFileManual').value = e.target.value;
});
const waForm = document.getElementById('waForm');
if (waForm) waForm.addEventListener('submit', async e => {
  e.preventDefault();
  const btn = document.getElementById('waSubmitBtn');
  btn.disabled = true; btn.textContent = '⏳ جارٍ فحص المستودع...';
  try {
    await waApi('/api/whatsapp', {
      method: 'POST',
      body: JSON.stringify({
        action: 'create',
        name: document.getElementById('waName').value.trim(),
        repo: document.getElementById('waRepo').value.trim(),
        branch: document.getElementById('waBranch').value.trim() || 'main',
        entry_file: document.getElementById('waEntryFileManual').value.trim() || document.getElementById('waEntryFile').value || '',
        phone_number_id: document.getElementById('waPhoneId').value.trim()
      })
    });
    toast('🟢 تم فحص المستودع وتشغيل بوت واتساب — كود الربط جاهز في البطاقة');
    e.target.reset();
    document.getElementById('waEntryFile').classList.add('hidden');
  } catch (err) { toast('❌ ' + err.message, false); }
  btn.disabled = false; btn.textContent = '🟢 فحص المستودع وتشغيل واتساب 24 ساعة';
  refreshWa();
});


setInterval(refresh, 5000);
setInterval(refreshWa, 7000);
refresh();
