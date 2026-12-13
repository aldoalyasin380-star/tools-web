// server.js - Spill.id backend (Express + SQLite)
const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { Readable } = require('stream');
const { execFileSync } = require('child_process');
const { checkMessage, rateLimit } = require('./filter');

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const CATS = ['Bucin', 'Sekolah', 'Kantor', 'Keluarga', 'Rahasia'];
const REPORT_LIMIT = 3; // report sebanyak ini -> disembunyikan, masuk antrean admin

fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
const db = new Database(path.join(__dirname, 'data', 'spill.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS confess (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    category TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'published',  -- published | pending
    likes INTEGER NOT NULL DEFAULT 0,
    reports INTEGER NOT NULL DEFAULT 0,
    flags TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_confess_status ON confess(status, id DESC);
`);

const q = {
  list: db.prepare(`SELECT id, text, category, likes, created_at AS t FROM confess WHERE status='published' ORDER BY id DESC LIMIT 100`),
  insert: db.prepare(`INSERT INTO confess (text, category, status, flags, created_at) VALUES (?, ?, ?, ?, ?)`),
  like: db.prepare(`UPDATE confess SET likes = likes + 1 WHERE id = ? AND status='published'`),
  report: db.prepare(`UPDATE confess SET reports = reports + 1, status = CASE WHEN reports + 1 >= ? THEN 'pending' ELSE status END WHERE id = ?`),
  pending: db.prepare(`SELECT id, text, category, reports, flags, created_at AS t FROM confess WHERE status='pending' ORDER BY id DESC LIMIT 200`),
  approve: db.prepare(`UPDATE confess SET status='published', reports=0 WHERE id = ?`),
  del: db.prepare(`DELETE FROM confess WHERE id = ?`),
};

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '10kb' }));
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); next(); });

// IP asli (di belakang Cloudflare Tunnel). Hanya dipakai di memori untuk rate limit, tidak disimpan ke DB.
const ipOf = (req) => req.headers['cf-connecting-ip'] || req.ip;
const done = new Set(); // dedup like/report per IP+id (reset berkala)
setInterval(() => done.clear(), 60 * 60_000).unref();

app.get('/api/confess', (req, res) => res.json(q.list.all()));

app.post('/api/confess', (req, res) => {
  const ip = ipOf(req);
  if (!rateLimit('post:' + ip, 3, 60_000)) return res.status(429).json({ error: 'Kebanyakan kirim, coba lagi sebentar.' });

  const text = String(req.body.text || '').trim();
  const category = CATS.includes(req.body.category) ? req.body.category : 'Rahasia';

  const { verdict, reasons } = checkMessage(text);
  if (verdict === 'block') {
    return res.status(400).json({ error: 'Pesan ditolak: ada kata kasar, nomor telepon, atau tidak sesuai aturan.' });
  }
  const status = verdict === 'review' ? 'pending' : 'published';
  q.insert.run(text, category, status, reasons.join('; ') || null, Date.now());
  res.json({ ok: true, status });
});

app.post('/api/confess/:id/like', (req, res) => {
  const id = Number(req.params.id);
  const key = 'like:' + ipOf(req) + ':' + id;
  if (!Number.isInteger(id) || done.has(key) || !rateLimit('like:' + ipOf(req), 30, 60_000)) return res.json({ ok: false });
  done.add(key);
  q.like.run(id);
  res.json({ ok: true });
});

app.post('/api/confess/:id/report', (req, res) => {
  const id = Number(req.params.id);
  const key = 'rep:' + ipOf(req) + ':' + id;
  if (!Number.isInteger(id) || done.has(key) || !rateLimit('rep:' + ipOf(req), 10, 60_000)) return res.json({ ok: false });
  done.add(key);
  q.report.run(REPORT_LIMIT, id);
  res.json({ ok: true });
});

// ---------- admin ----------
function admin(req, res, next) {
  if (!ADMIN_TOKEN) return res.status(503).json({ error: 'ADMIN_TOKEN belum diset' });
  const given = Buffer.from(String(req.headers['x-admin-token'] || ''));
  const real = Buffer.from(ADMIN_TOKEN);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    return res.status(401).json({ error: 'Token salah' });
  }
  next();
}
app.get('/api/admin/pending', admin, (req, res) => res.json(q.pending.all()));
app.post('/api/admin/:id/approve', admin, (req, res) => { q.approve.run(Number(req.params.id)); res.json({ ok: true }); });
app.delete('/api/admin/:id', admin, (req, res) => { q.del.run(Number(req.params.id)); res.json({ ok: true }); });


// ---------- monitoring ----------
const startedAt = Date.now();
const snap = () => os.cpus().map((c) => ({ ...c.times }));
let prevCpu = snap();
let prevProc = process.cpuUsage();
let prevT = Date.now();
let cpu = { total: 0, cores: [], app: 0 };
setInterval(() => {
  const cur = snap();
  const cores = cur.map((t, i) => {
    const p = prevCpu[i];
    const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
    const tot = sum(t) - sum(p);
    return tot > 0 ? Math.round((1 - (t.idle - p.idle) / tot) * 100) : 0;
  });
  const now = Date.now();
  const pu = process.cpuUsage(prevProc);
  const app = Math.round(((pu.user + pu.system) / 1000 / (now - prevT)) * 100);
  cpu = { total: Math.round(cores.reduce((a, b) => a + b, 0) / (cores.length || 1)), cores, app };
  prevCpu = cur; prevProc = process.cpuUsage(); prevT = now;
}, 2000).unref();

const readNum = (p) => { try { const v = fs.readFileSync(p, 'utf8').trim(); return v === 'max' ? null : Number(v); } catch { return null; } };

app.get('/api/admin/stats', admin, (req, res) => {
  const total = os.totalmem(), free = os.freemem();
  const cgMax = readNum('/sys/fs/cgroup/memory.max') ?? readNum('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  const cgCur = readNum('/sys/fs/cgroup/memory.current') ?? readNum('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  const memLimit = cgMax && cgMax < 1e15 ? cgMax : total;
  const memUsed = cgCur ?? total - free;

  let disk = null;
  try { const d = fs.statfsSync('/'); disk = { total: d.blocks * d.bsize, free: d.bavail * d.bsize }; } catch {}

  let dbSize = 0;
  for (const f of ['spill.db', 'spill.db-wal']) { try { dbSize += fs.statSync(path.join(__dirname, 'data', f)).size; } catch {} }
  const count = (st) => db.prepare('SELECT COUNT(*) n FROM confess WHERE status = ?').get(st).n;

  let top = [];
  try {
    top = execFileSync('ps', ['-eo', 'pid,pcpu,pmem,comm', '--sort=-pmem'], { timeout: 1500 })
      .toString().trim().split('\n').slice(1, 7)
      .map((l) => { const [pid, pcpu, pmem, ...c] = l.trim().split(/\s+/); return { pid, cpu: pcpu, mem: pmem, cmd: c.join(' ') }; });
  } catch {}

  const m = process.memoryUsage();
  res.json({
    cpu, cpuModel: (os.cpus()[0] || {}).model || '-', cores: os.cpus().length, load: os.loadavg(),
    mem: { used: memUsed, limit: memLimit, hostTotal: total, hostFree: free },
    app: { rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, uptime: Math.round((Date.now() - startedAt) / 1000), pid: process.pid, node: process.version },
    sys: { host: os.hostname(), platform: os.platform() + ' ' + os.release(), uptime: Math.round(os.uptime()) },
    disk, db: { size: dbSize, published: count('published'), pending: count('pending') },
    top, expires: expiry(), now: Date.now(),
  });
});


// ---------- perawatan otomatis + backup ----------
const BACKUP_DIR = path.join(__dirname, 'backups');
fs.mkdirSync(BACKUP_DIR, { recursive: true });

async function backup() {
  const file = path.join(BACKUP_DIR, 'spill-' + new Date().toISOString().slice(0, 10) + '.db');
  await db.backup(file);
  fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.db')).sort().slice(0, -7)
    .forEach((f) => fs.unlinkSync(path.join(BACKUP_DIR, f))); // simpan 7 terakhir
  const { TG_BOT_TOKEN, TG_CHAT_ID } = process.env;
  if (TG_BOT_TOKEN && TG_CHAT_ID) { // kirim salinan ke Telegram (di luar server)
    try {
      const fd = new FormData();
      fd.append('chat_id', TG_CHAT_ID);
      fd.append('document', new Blob([fs.readFileSync(file)]), path.basename(file));
      const tg = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd });
      if (!tg.ok) console.error('Backup Telegram ditolak:', tg.status, await tg.text());
      else console.log('Backup terkirim ke Telegram');
    } catch (e) { console.error('Backup Telegram gagal:', e.message); }
  }
  return file;
}

function maintenance() {
  try {
    db.prepare(`DELETE FROM confess WHERE status='pending' AND created_at < ?`).run(Date.now() - 14 * 86400e3); // antrean basi
    db.prepare('DELETE FROM ngl_msg WHERE created_at < ?').run(Date.now() - 60 * 86400e3);
    db.pragma('wal_checkpoint(TRUNCATE)');
    expiryAlert();
    db.pragma('optimize');
    for (const f of ['cf.log', 'nohup.out']) { // log tunnel jangan menumpuk
      const p = path.join(__dirname, f);
      try { if (fs.statSync(p).size > 5 * 1024 * 1024) fs.truncateSync(p, 0); } catch {}
    }
    if (process.memoryUsage().rss > (Number(process.env.MAX_RSS_MB) || 300) * 1048576) {
      console.log('RSS terlalu tinggi, restart (PM2 akan menyalakan lagi)');
      process.exit(0);
    }
  } catch (e) { console.error('Maintenance error:', e.message); }
}
setInterval(maintenance, 60 * 60_000).unref();
setTimeout(() => backup().catch((e) => console.error(e.message)), 60_000).unref();
setInterval(() => backup().catch((e) => console.error(e.message)), 24 * 3600_000).unref();

app.get('/api/admin/backup', admin, async (req, res) => {
  try { res.download(await backup()); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/maintenance', admin, (req, res) => { maintenance(); res.json({ ok: true }); });

// ---------- tabel tambahan + expired VPS ----------
db.exec(`
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS ngl_user (name TEXT PRIMARY KEY, key TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ngl_msg (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_ngl ON ngl_msg(name, id DESC);
`);
const getMeta = (k) => (db.prepare('SELECT v FROM meta WHERE k=?').get(k) || {}).v;
const setMeta = (k, v) => db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);

function expiry() {
  const d = getMeta('expires_at') || process.env.EXPIRES_AT;
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const end = new Date(d + 'T23:59:59+07:00').getTime(); // sampai akhir hari (WIB)
  return { date: d, daysLeft: Math.floor((end - Date.now()) / 86400e3) };
}
async function tgText(text) {
  const { TG_BOT_TOKEN: t, TG_CHAT_ID: c } = process.env;
  if (!t || !c) return;
  try { await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: c, text }) }); }
  catch (e) { console.error('Telegram gagal:', e.message); }
}
async function expiryAlert() {
  const e = expiry(); if (!e) return;
  const key = e.date + ':' + e.daysLeft + ':' + new Date().toISOString().slice(0, 10);
  if (!(e.daysLeft < 0 || [7, 3, 2, 1, 0].includes(e.daysLeft)) || getMeta('alerted') === key) return;
  setMeta('alerted', key);
  await tgText(e.daysLeft < 0
    ? `⚠️ VPS Spill.id SUDAH EXPIRED (${e.date}). Perpanjang dan pastikan backup tersimpan!`
    : `⏳ VPS Spill.id expired ${e.daysLeft === 0 ? 'HARI INI' : 'dalam ' + e.daysLeft + ' hari'} (${e.date}). Perpanjang dan cek backup.`);
}
setTimeout(expiryAlert, 30_000).unref();
app.post('/api/admin/expiry', admin, (req, res) => {
  const d = String(req.body.date || '');
  if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: 'Format tanggal salah' });
  setMeta('expires_at', d); res.json({ ok: true });
});

// ---------- downloader TikTok ----------
const TT_HOST = /^(www\.|vm\.|vt\.|m\.)?tiktok\.com$/;
const okMedia = (h) => /(^|\.)(tikwm\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokv\.com)$/.test(h);
app.get('/api/tiktok', async (req, res) => {
  if (!rateLimit('tt:' + ipOf(req), 5, 60_000)) return res.status(429).json({ error: 'Kebanyakan, coba lagi sebentar.' });
  let u; try { u = new URL(String(req.query.url || '')); } catch { return res.status(400).json({ error: 'Link tidak valid' }); }
  if (u.protocol !== 'https:' || !TT_HOST.test(u.hostname)) return res.status(400).json({ error: 'Hanya link TikTok' });
  try {
    const r = await fetch('https://www.tikwm.com/api/?hd=1&url=' + encodeURIComponent(u.href), { signal: AbortSignal.timeout(12000) });
    const j = await r.json();
    if (j.code !== 0 || !j.data) return res.status(502).json({ error: 'Video tidak ditemukan atau layanan sedang sibuk' });
    const abs = (x) => (!x ? null : x.startsWith('http') ? x : 'https://www.tikwm.com' + x);
    const d = j.data;
    res.json({ title: d.title || '', author: (d.author && d.author.nickname) || '', cover: abs(d.cover), video: abs(d.hdplay || d.play), music: abs(d.music) });
  } catch { res.status(502).json({ error: 'Layanan downloader sedang bermasalah' }); }
});
let ttActive = 0; // batasi 2 unduhan sekaligus supaya RAM aman
app.get('/api/tiktok/dl', async (req, res) => {
  let u; try { u = new URL(String(req.query.u || '')); } catch { return res.status(400).end(); }
  if (u.protocol !== 'https:' || !okMedia(u.hostname)) return res.status(400).end();
  if (ttActive >= 2) return res.status(429).json({ error: 'Antrean penuh, coba lagi sebentar' });
  ttActive++; let freed = false; const free = () => { if (!freed) { freed = true; ttActive--; } };
  try {
    const r = await fetch(u.href, { signal: AbortSignal.timeout(60000) });
    if (!r.ok || !r.body || !okMedia(new URL(r.url).hostname)) { free(); return res.status(502).end(); }
    if (Number(r.headers.get('content-length') || 0) > 100 * 1048576) { free(); return res.status(413).end(); }
    const type = r.headers.get('content-type') || 'video/mp4';
    res.set({ 'Content-Type': type, 'Content-Disposition': `attachment; filename="tiktok.${type.startsWith('audio') ? 'mp3' : 'mp4'}"` });
    const st = Readable.fromWeb(r.body); st.on('error', free); res.on('close', free); st.pipe(res);
  } catch { free(); if (!res.headersSent) res.status(502).end(); }
});

// ---------- link pesan anonim (NGL-style) ----------
const NAME_RE = /^[a-z0-9_]{3,20}$/;
const hashKey = (k) => crypto.createHash('sha256').update(String(k)).digest('hex');
const nglUser = (n) => db.prepare('SELECT key FROM ngl_user WHERE name=?').get(n);
function nglOwner(req, res, next) {
  const n = String(req.params.name).toLowerCase(), u = nglUser(n);
  if (!u) return res.status(404).json({ error: 'Link tidak ada' });
  if (hashKey(req.headers['x-key'] || '') !== u.key) return res.status(401).json({ error: 'Kunci salah' });
  req.nglName = n; next();
}
app.post('/api/ngl', (req, res) => {
  if (!rateLimit('nglc:' + ipOf(req), 3, 60_000)) return res.status(429).json({ error: 'Kebanyakan, coba lagi sebentar.' });
  const name = String(req.body.name || '').toLowerCase().trim();
  if (!NAME_RE.test(name)) return res.status(400).json({ error: 'Nama 3-20 karakter: huruf kecil, angka, atau _' });
  if (nglUser(name)) return res.status(409).json({ error: 'Nama sudah dipakai' });
  const key = crypto.randomBytes(12).toString('hex');
  db.prepare('INSERT INTO ngl_user (name, key, created_at) VALUES (?,?,?)').run(name, hashKey(key), Date.now());
  res.json({ name, key });
});
app.get('/api/ngl/:name', (req, res) => (nglUser(String(req.params.name).toLowerCase()) ? res.json({ ok: true }) : res.status(404).json({ error: 'Link tidak ada' })));
app.post('/api/ngl/:name/send', (req, res) => {
  const n = String(req.params.name).toLowerCase();
  if (!nglUser(n)) return res.status(404).json({ error: 'Link tidak ada' });
  if (!rateLimit('ngl:' + ipOf(req) + ':' + n, 5, 60_000)) return res.status(429).json({ error: 'Kebanyakan, coba lagi sebentar.' });
  const text = String(req.body.text || '').trim();
  if (text.length < 2 || text.length > 500) return res.status(400).json({ error: 'Pesan 2-500 karakter' });
  if (checkMessage(text).verdict === 'block') return res.status(400).json({ error: 'Pesan ditolak: ada kata kasar atau nomor telepon.' });
  db.prepare('INSERT INTO ngl_msg (name, text, created_at) VALUES (?,?,?)').run(n, text, Date.now());
  db.prepare('DELETE FROM ngl_msg WHERE name=? AND id NOT IN (SELECT id FROM ngl_msg WHERE name=? ORDER BY id DESC LIMIT 500)').run(n, n);
  res.json({ ok: true });
});
app.get('/api/ngl/:name/inbox', nglOwner, (req, res) =>
  res.json(db.prepare('SELECT id, text, created_at AS t FROM ngl_msg WHERE name=? ORDER BY id DESC LIMIT 200').all(req.nglName)));
app.delete('/api/ngl/:name/msg/:id', nglOwner, (req, res) => {
  db.prepare('DELETE FROM ngl_msg WHERE id=? AND name=?').run(Number(req.params.id), req.nglName); res.json({ ok: true });
});
app.get('/u/:name', (req, res) => res.sendFile(path.join(__dirname, 'public', 'u.html')));

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => console.log('Spill.id jalan di port ' + PORT));
