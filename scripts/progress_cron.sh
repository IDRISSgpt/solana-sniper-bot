#!/usr/bin/env bash
# progress_cron.sh - safe wrapper for cron to run progress checks
set -euo pipefail

cd /home/idriss/solana-sniper-bot || exit 1

# load env vars from .env if present (export them)
set -a
[ -f .env ] && . .env
set +a

# find node
NODE_BIN="$(command -v node || echo /usr/bin/node)"

# ensure logs dir exists
mkdir -p logs

# run scan:update then send (stderr/stdout of send is appended)
"$NODE_BIN" scripts/progress.mjs scan:update
"$NODE_BIN" scripts/progress.mjs send >> logs/progress-cron.log 2>&1
