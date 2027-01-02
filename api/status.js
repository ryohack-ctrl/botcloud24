// BotCloud24 — Cloud status (public, read-only): counts, uptime, storage, activity
const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const TG_KEY = 'botcloud24:telegram-bots:v2';
const WA_KEY = 'botcloud24:whatsapp-bots:v2';
async function kvCmd(...args) {
  if (!KV_URL || !KV_TOKEN) return null;
  const res = await fetch(KV_URL, { method: 'POST', headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  if (!res.ok) throw new Error('KV error ' + res.status);
  return (await res.json()).result;
}
async function load(key) { try { const r = await kvCmd('GET', key); return r ? JSON.parse(r) : []; } catch (e) { return []; } }
function summarize(bots) {
  const now = Date.now();
  return {
    total: bots.length,
    running: bots.filter(b => b.running).length,
    msgs: bots.reduce((s, b) => s + (b.msgs_received || 0), 0),
    recent_activity: bots.filter(b => b.last_activity_at && now - b.last_activity_at < 24 * 3600 * 1000).length,
    last_activity_at: bots.reduce((m, b) => Math.max(m, b.last_activity_at || 0), 0) || null
  };
}
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  try {
    const [tg, wa] = await Promise.all([load(TG_KEY), load(WA_KEY)]);
    const t = summarize(tg), w = summarize(wa);
    res.json({
      ok: true, service: 'BotCloud24', time: new Date().toISOString(),
      storage: KV_URL ? 'vercel-kv' : 'memory',
      telegram: t, whatsapp: w,
      total_bots: t.total + w.total, running_bots: t.running + w.running,
      total_msgs: t.msgs + w.msgs
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
};
