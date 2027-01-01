// BotCloud24 (simple) — mobile UI talking to /api/bots on Vercel
const PLAT = { telegram: { icon: '✈️', label: 'تيليجرام' }, whatsapp: { icon: '🟢', label: 'واتساب' } };
let bots = [];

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
  t._h = setTimeout(() => t.classList.remove('show'), 3400);
}
async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('خطأ ' + res.status));
  return data;
}

function render() {
  document.getElementById('botsList').innerHTML = bots.map(b => {
    const p = PLAT[b.platform] || PLAT.telegram;
    return `
    <article class="bot ${b.running ? 'running' : ''}">
      <div class="bot-top">
        <div class="bic">${p.icon}</div>
        <div style="flex:1">
          <h4>${esc(b.name)} <span class="tag ${b.running ? 'on' : 'off'}">${b.running ? '● يعمل' : '● متوقف'}</span></h4>
          <div class="meta">${p.label} • ⏱️ ${fmt(b.uptime_sec)} ${b.restarts ? '• 🔄 ' + b.restarts : ''}</div>
        </div>
      </div>
      <div class="bot-stats">
        <span>💻 CPU <b>${b.running ? (b.cpu || 0) + '%' : '—'}</b></span>
        <span>🧠 RAM <b>${b.running ? (b.ram_mb || 0) + ' MB' : '—'}</b></span>
        <span>🔑 التوكن <b>${b.has_token ? 'محفوظ ✓' : 'غير موجود'}</b></span>
      </div>
      <div class="bot-actions">
        ${b.running
          ? `<button class="abtn stop" onclick="stopBot('${b.id}')">⏸️ إيقاف</button>`
          : `<button class="abtn start" onclick="startBot('${b.id}')">▶️ تشغيل 24 ساعة</button>`}
        <button class="abtn code" onclick="toggleLogs('${b.id}')">📜 اللوجز</button>
        <button class="abtn del" onclick="deleteBot('${b.id}')">🗑️ حذف</button>
      </div>
      <div class="logs hidden" id="logs-${b.id}">جارٍ تحميل اللوجز...</div>
    </article>`;
  }).join('');
  document.getElementById('emptyState').classList.toggle('hidden', bots.length > 0);
  document.getElementById('botCount').textContent = bots.length ? `(${bots.length})` : '';
  const tg = bots.filter(b => b.platform === 'telegram' && b.running).length;
  const wa = bots.filter(b => b.platform === 'whatsapp' && b.running).length;
  document.getElementById('stTelegram').textContent = tg ? `● ${tg} يعمل الآن` : '● جاهز للتشغيل';
  document.getElementById('stWhatsapp').textContent = wa ? `● ${wa} يعمل الآن` : '● جاهز للتشغيل';
}

window.toggleLogs = async function (id) {
  const box = document.getElementById('logs-' + id);
  if (!box.classList.contains('hidden')) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  try {
    const d = await api(`/api/bots?id=${id}`);
    const lines = (d.bot && d.bot.logs) || [];
    box.innerHTML = lines.length
      ? lines.slice().reverse().map(l => `<div>${esc(l)}</div>`).join('')
      : 'لا توجد لوجز بعد — شغّل البوت.';
  } catch (e) { box.innerHTML = 'خطأ: ' + esc(e.message); }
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
  if (!confirm('حذف البوت نهائياً؟')) return;
  try { await api('/api/bots', { method: 'POST', body: JSON.stringify({ action: 'delete', id }) }); toast('🗑️ تم حذف البوت'); }
  catch (e) { toast('❌ ' + e.message, false); }
  refresh();
};

async function refresh() {
  try { const d = await api('/api/bots'); bots = d.bots || []; render(); }
  catch (e) { /* keep last state */ }
}

document.getElementById('addForm').addEventListener('submit', async e => {
  e.preventDefault();
  const body = {
    action: 'create',
    name: document.getElementById('fName').value.trim(),
    platform: document.getElementById('fPlatform').value,
    token: document.getElementById('fToken').value.trim(),
    code: document.getElementById('fCode').value.trim(),
    autostart: document.getElementById('fAuto').value === '1'
  };
  try {
    await api('/api/bots', { method: 'POST', body: JSON.stringify(body) });
    toast('🚀 تم نشر البوت على السحابة!');
    e.target.reset();
  } catch (err) { toast('❌ ' + err.message, false); }
  refresh();
});

setInterval(refresh, 5000);
refresh();
