// server.js - Spill.id backend (Express + SQLite)
const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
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
    top, now: Date.now(),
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
      await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd });
    } catch (e) { console.error('Backup Telegram gagal:', e.message); }
  }
  return file;
}

function maintenance() {
  try {
    db.prepare(`DELETE FROM confess WHERE status='pending' AND created_at < ?`).run(Date.now() - 14 * 86400e3); // antrean basi
    db.pragma('wal_checkpoint(TRUNCATE)');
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

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => console.log('Spill.id jalan di port ' + PORT));
