// server.js - Spill.id backend (Express + SQLite)
const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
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

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => console.log('Spill.id jalan di port ' + PORT));
