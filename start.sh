#!/bin/bash
# start.sh - nyalakan semuanya (app + tunnel). Aman dijalankan berulang, mis. setelah VPS restart.
cd "$(dirname "$0")"
set -a; [ -f .env ] && . ./.env; set +a
command -v pm2 >/dev/null || npm i -g pm2
pm2 describe spill-id >/dev/null 2>&1 && pm2 restart spill-id --update-env || pm2 start ecosystem.config.js
pm2 save >/dev/null
pkill -f "cloudflared tunnel" 2>/dev/null
nohup cloudflared tunnel --url http://localhost:${PORT:-3000} >> cf.log 2>&1 &
URL=""
for i in $(seq 1 20); do
  sleep 1
  URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' cf.log | tail -1)
  [ -n "$URL" ] && break
done
echo "$URL" > url.txt
echo "Web   : $URL"
echo "Admin : $URL/admin.html"
