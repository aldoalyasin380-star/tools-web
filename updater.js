// updater.js - cek GitHub tiap menit. Kalau ada commit baru: pull, npm install bila perlu, restart app bila perlu.
// Jalan sebagai proses PM2 sendiri (spill-updater), lihat ecosystem.config.js
const { execFile } = require('child_process');
const run = require('util').promisify(execFile);

const DIR = __dirname;
const EVERY = (Number(process.env.UPDATE_INTERVAL) || 60) * 1000;
const APP = 'spill-id';
const sh = async (cmd, args, timeout = 120000) => (await run(cmd, args, { cwd: DIR, timeout })).stdout.trim();

async function notify(text) {
  console.log(text);
  const { TG_BOT_TOKEN: t, TG_CHAT_ID: c } = process.env;
  if (!t || !c) return;
  try { await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: c, text }) }); } catch {}
}

let busy = false, badRemote = '', lastErr = '';
async function check() {
  if (busy) return; busy = true;
  try {
    const branch = await sh('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
    await sh('git', ['fetch', '--quiet', 'origin']);
    const local = await sh('git', ['rev-parse', 'HEAD']);
    const remote = await sh('git', ['rev-parse', 'origin/' + branch]);
    if (local === remote || remote === badRemote) return;

    const files = (await sh('git', ['diff', '--name-only', local, remote])).split('\n').filter(Boolean);
    await sh('git', ['merge', '--ff-only', '--quiet', 'origin/' + branch]);

    if (files.some((f) => /^package(-lock)?\.json$/.test(f))) await sh('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], 300000);

    const needRestart = files.some((f) => !f.startsWith('public/') && !/\.(md|txt)$/.test(f) && !['.gitignore', '.env.example', 'updater.js'].includes(f));
    if (needRestart) {
      try { // jangan restart kalau kodenya rusak, kembalikan ke versi sebelumnya
        for (const f of ['server.js', 'filter.js', 'monitor.js']) await sh('node', ['--check', f], 20000);
      } catch (e) {
        await sh('git', ['reset', '--hard', local]);
        badRemote = remote;
        await notify(`⚠️ Update ${remote.slice(0, 7)} dibatalkan: kode error, dikembalikan ke ${local.slice(0, 7)}.`);
        return;
      }
      await sh('pm2', ['restart', APP, '--update-env']);
    }
    lastErr = '';
    await notify(`✅ Update terpasang (${remote.slice(0, 7)}): ${files.length} file${needRestart ? ', server di-restart' : ', tanpa restart'}.`);
    if (files.includes('updater.js')) process.exit(0); // PM2 menyalakan ulang dengan kode baru
  } catch (e) {
    const msg = String(e.stderr || e.message).slice(0, 300);
    if (msg !== lastErr) { lastErr = msg; await notify('❌ Auto-update gagal: ' + msg); }
  } finally { busy = false; }
}
check();
setInterval(check, EVERY);
