// Jalankan: node test.js
const { checkMessage, rateLimit } = require('./filter');

const samples = [
  'Aku suka sama temen sekelas, tapi takut bilang',
  'dasar a n j 1 n g lo',
  'anjinggg banget sih',
  'hubungi aku 0812-3456-7890',
  'wa: 628123456789',
  'follow ig: budi_ganteng',
  'cek https://bit.ly/abc',
  'AKU BENCI SEMUA ORANG DI SINI SEKARANG JUGA',
  'si Budi kelas 9A itu tukang bohong',
];

for (const s of samples) {
  const r = checkMessage(s);
  console.log(r.verdict.padEnd(7), '|', s, r.reasons.length ? '->' : '', r.reasons.join(', '));
}

// Contoh di route Express/Fastify:
//
// app.post('/api/confess', (req, res) => {
//   if (!rateLimit(req.ip)) return res.status(429).json({ error: 'Kebanyakan, coba lagi nanti' });
//   const { verdict, reasons } = checkMessage(req.body.text);
//   if (verdict === 'block') return res.status(400).json({ error: 'Pesan ditolak', reasons });
//   const status = verdict === 'review' ? 'pending' : 'published';
//   // simpan ke PocketBase/SQLite dengan field status
//   res.json({ ok: true, status });
// });
//
// Catatan: di belakang Cloudflare Tunnel, IP asli ada di header 'cf-connecting-ip'.
