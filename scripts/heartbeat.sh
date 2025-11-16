#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Load .env safely; if it isn't shell-friendly, try a sanitized copy.
if [ -f .env ]; then
  if ! ( set -a; source .env >/dev/null 2>&1; set +a ); then
    echo "[heartbeat] .env not shell-friendly; creating .env.shell" >&2
    awk '
      /^[[:space:]]*#/ { next }      # skip comments
      /^[[:space:]]*$/ { next }      # skip blanks
      { line=$0
        sub(/^[[:space:]]*/, "", line)
        sub(/[[:space:]]*$/, "", line)
        sub(/^export[[:space:]]+/, "", line)
        sub(/:[[:space:]]*/, "=", line)  # turn KEY: value -> KEY=value
        print line
      }' .env > .env.shell
    set -a; source .env.shell; set +a
  fi
fi

ADDR="${ADDR:-7WXFJ2gBbuuAzueG3qGnHgy1eMzigumsBVGNmVJ9rFnv}"
LOCAL_BASE="${LOCAL_BASE:-http://127.0.0.1:${PORT:-3000}}"

ts() { date -u +%FT%TZ; }

hc=$(curl -m 8 -sS -o /dev/null -w "%{http_code}" \
  "https://api.helius.xyz/v0/addresses/$ADDR/balances?api-key=${HELIUS_KEY:-}")
sc=$(curl -m 8 -sS -o /dev/null -w "%{http_code}" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' \
  "https://solana-mainnet.api.syndica.io/api-key/${SYNDICA_KEY:-}")
# simple SOL->USDC quote (1e6 lamports)
jqh="inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000&slippageBps=50"
jc=$(curl -m 8 -sS -o /dev/null -w "%{http_code}" \
  -H "X-API-KEY: ${JUP_API_KEY:-}" \
  "https://quote-api.jup.ag/v6/quote?$jqh")
lc=$(curl -m 6 -sS -o /dev/null -w "%{http_code}" "$LOCAL_BASE/api/health" || echo 000)

mkdir -p data
printf '{"ts":"%s","helius":%s,"syndica":%s,"jupiter":%s,"local":%s}\n' "$(ts)" "$hc" "$sc" "$jc" "$lc" > data/heartbeat.json
echo "$(ts) helius=$hc syndica=$sc jupiter=$jc local=$lc" >> data/heartbeat.log
