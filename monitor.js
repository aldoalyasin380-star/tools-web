// monitor.js - monitoring live di terminal. Jalankan: npm run monitor
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.ADMIN_TOKEN || '';
const C = { r: '\x1b[31m', g: '\x1b[32m', y: '\x1b[33m', d: '\x1b[2m', b: '\x1b[1m', x: '\x1b[0m' };
const fmtB = (b) => (b == null ? '-' : b > 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : (b / 1048576).toFixed(0) + ' MB');
const fmtT = (s) => `${Math.floor(s / 86400)}h ${Math.floor((s % 86400) / 3600)}j ${Math.floor((s % 3600) / 60)}m`;
const bar = (p, w = 28) => {
  const n = Math.round((Math.min(100, p) / 100) * w);
  const col = p > 85 ? C.r : p > 60 ? C.y : C.g;
  return col + '█'.repeat(n) + C.d + '░'.repeat(w - n) + C.x + ' ' + String(p).padStart(3) + '%';
};

async function tick() {
  let out;
  try {
    const r = await fetch(`http://localhost:${PORT}/api/admin/stats`, { headers: { 'x-admin-token': TOKEN } });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' (cek ADMIN_TOKEN di .env)');
    const s = await r.json();
    const memP = Math.round((s.mem.used / s.mem.limit) * 100);
    const diskP = s.disk ? Math.round((1 - s.disk.free / s.disk.total) * 100) : 0;
    const e = s.expires;
    const ex = !e ? C.y + 'belum diset (atur di halaman admin)' + C.x
      : e.daysLeft < 0 ? C.r + 'SUDAH EXPIRED ' + -e.daysLeft + ' hari lalu' + C.x + ' (' + e.date + ')'
      : (e.daysLeft <= 7 ? C.r : e.daysLeft <= 14 ? C.y : C.g) + e.daysLeft + ' hari lagi' + C.x + ' (' + e.date + ')';
    out = `${C.b}SPILL.ID MONITOR${C.x}  ${C.d}${s.sys.host} · ${s.sys.platform} · up ${fmtT(s.sys.uptime)}${C.x}\n\n` +
      `CPU server  ${bar(s.cpu.total)}\nCPU app     ${bar(s.cpu.app)}\n` +
      `RAM         ${bar(memP)}  ${fmtB(s.mem.used)} / ${fmtB(s.mem.limit)}\n` +
      (s.disk ? `Disk        ${bar(diskP)}  ${fmtB(s.disk.total - s.disk.free)} / ${fmtB(s.disk.total)}\n` : '') +
      `\n${C.d}${s.cpuModel} · ${s.cores} core · load ${s.load.map((x) => x.toFixed(2)).join(' ')}${C.x}\n` +
      s.cpu.cores.map((p, i) => `core ${String(i).padEnd(2)} ${bar(p, 20)}`).join('\n') +
      `\n\nApp: PID ${s.app.pid} · Node ${s.app.node} · up ${fmtT(s.app.uptime)}\n` +
      `Memori app: RSS ${fmtB(s.app.rss)} · heap ${fmtB(s.app.heapUsed)}/${fmtB(s.app.heapTotal)}\n` +
      `Database: ${fmtB(s.db.size)} · tayang ${s.db.published} · antrean ${s.db.pending}\n` +
      `VPS expired: ${ex}\n` +
      (s.top.length ? `\n${C.b}PID     CPU%   MEM%   CMD${C.x}\n` + s.top.map((p) => `${String(p.pid).padEnd(8)}${String(p.cpu).padEnd(7)}${String(p.mem).padEnd(7)}${p.cmd}`).join('\n') + '\n' : '') +
      `\n${C.d}Ctrl+C untuk keluar · refresh 2 detik${C.x}\n`;
  } catch (e) {
    out = `${C.r}Gagal: ${e.message}${C.x}\nServer jalan? Coba: pm2 status\n`;
  }
  process.stdout.write('\x1b[2J\x1b[H' + out);
}
tick();
setInterval(tick, 2000);
