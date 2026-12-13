// filter.js - filter konten menfess (CommonJS, tanpa dependency)
// Hasil: { verdict: 'allow' | 'review' | 'block', reasons: [...] }

// Tambah/ubah daftar ini sesuai kebutuhan
const BAD_WORDS = [
  'anjing', 'babi', 'bangsat', 'bajingan', 'kontol', 'memek', 'ngentot',
  'tolol', 'goblok', 'bego', 'kampret', 'jancok', 'asu', 'pelacur', 'jablay',
];

// Kata yang tidak langsung diblok, tapi ditahan untuk dicek admin
const REVIEW_WORDS = [
  'bunuh', 'mati aja', 'bunuh diri', 'viral in', 'sebarin', 'open bo',
  'jual foto', 'video bokep', 'togel', 'slot gacor', 'judi',
];

const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', '$': 's', '!': 'i' };

// "a n j 1 n g" / "a.n.j.i.n.g" -> "anjing"; "anjinggg" -> "anjing"
function normalize(text) {
  let s = text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[0134578@$!]/g, (c) => LEET[c]);
  // gabungkan huruf tunggal yang dipisah spasi/titik/simbol
  s = s.replace(/\b(?:[a-z][\s.\-_*,]+){2,}[a-z]\b/g, (m) => m.replace(/[\s.\-_*,]/g, ''));
  // huruf berulang >2 jadi 1 (anjinggg -> anjing)
  s = s.replace(/([a-z])\1{2,}/g, '$1');
  return s;
}

// Nomor HP Indonesia: 08xx, +628xx, 628xx (boleh dipisah spasi/strip/titik)
function hasPhone(text) {
  const digits = text.replace(/[\s.\-()]/g, '');
  return /(?:\+?62|0)8\d{8,11}/.test(digits);
}

function hasLink(text) {
  return /(https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|id|net|org|xyz|io|me|co|link|site)\b|t\.me\/|wa\.me\/|bit\.ly)/i.test(text);
}

function hasHandle(text) {
  // @username atau "ig: nama", "wa: 08.."
  return /(^|\s)@[a-z0-9_.]{3,}/i.test(text) || /\b(ig|insta|instagram|tiktok|tt|line|wa|whatsapp)\s*[:=]\s*\S+/i.test(text);
}

function checkMessage(text) {
  const reasons = [];
  const raw = String(text || '').trim();

  if (raw.length < 3) return { verdict: 'block', reasons: ['terlalu pendek'] };
  if (raw.length > 1000) return { verdict: 'block', reasons: ['terlalu panjang'] };

  const norm = normalize(raw);
  const squashed = norm.replace(/[^a-z]/g, ''); // cek juga versi tanpa spasi

  let blocked = false;
  for (const w of BAD_WORDS) {
    const re = new RegExp('\\b' + w + '\\b');
    if (re.test(norm) || (w.length >= 5 && squashed.includes(w))) {
      reasons.push('kata kasar: ' + w);
      blocked = true;
    }
  }

  if (hasPhone(raw)) { reasons.push('nomor telepon'); blocked = true; }

  let needReview = false;
  if (hasLink(raw)) { reasons.push('ada link'); needReview = true; }
  if (hasHandle(raw)) { reasons.push('ada username/kontak'); needReview = true; }
  for (const w of REVIEW_WORDS) {
    if (norm.includes(w)) { reasons.push('perlu dicek: ' + w); needReview = true; }
  }
  // huruf kapital berlebihan = sering spam/marah-marah
  const letters = raw.replace(/[^a-zA-Z]/g, '');
  if (letters.length > 15 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.7) {
    reasons.push('kapital berlebihan'); needReview = true;
  }

  if (blocked) return { verdict: 'block', reasons };
  if (needReview) return { verdict: 'review', reasons };
  return { verdict: 'allow', reasons };
}

// Rate limit sederhana per IP/sesi (in-memory, cukup untuk 1 proses PM2)
const hits = new Map();
function rateLimit(key, max = 5, windowMs = 60_000) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  return arr.length <= max; // false = kena limit
}
setInterval(() => hits.clear(), 10 * 60_000).unref();

module.exports = { checkMessage, normalize, rateLimit };
