# Spill.id

Tools gratis + menfess anonim. Express + SQLite, filter di `filter.js`.

## Jalankan di VPS

```bash
git clone <repo-kamu> spill && cd spill
cp .env.example .env && nano .env      # isi ADMIN_TOKEN dengan string acak
npm install
npm i -g pm2
pm2 start ecosystem.config.js
pm2 save && pm2 startup
```

Butuh Node 20.6+. Cek: `node -v`.

## Cloudflare Tunnel (tembus NAT)

```bash
cloudflared tunnel login
cloudflared tunnel create spill
cloudflared tunnel route dns spill spill.id
```

`~/.cloudflared/config.yml`:

```yaml
tunnel: spill
credentials-file: /root/.cloudflared/<ID>.json
ingress:
  - hostname: spill.id
    service: http://localhost:3000
  - service: http_status:404
```

```bash
cloudflared service install
```

Di dashboard Cloudflare, aktifkan Rate Limiting / Bot Fight Mode untuk `/api/confess`.

## Admin

Buka `/admin.html`, masukkan `ADMIN_TOKEN`. Isinya antrean pesan yang
kena flag filter atau di-report 3x. Setujui atau hapus.

## Endpoint

- `GET /api/confess`
- `POST /api/confess` `{text, category}`
- `POST /api/confess/:id/like`
- `POST /api/confess/:id/report`
- `GET /api/admin/pending` (header `x-admin-token`)
- `POST /api/admin/:id/approve`, `DELETE /api/admin/:id`
