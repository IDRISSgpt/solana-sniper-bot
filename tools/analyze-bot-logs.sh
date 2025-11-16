#!/usr/bin/env bash
set -euo pipefail

# -----------------------------
# solana-sniper-bot log analyzer
# -----------------------------
# Reads current + rotated PM2 logs (autosell + sniper), counts signals/sells/failures,
# and estimates ROI for enabling a reliable WS stream (e.g., ChainStream).
#
# Usage:
#   bash tools/analyze-bot-logs.sh [LINES] [AVG_NET_PER_TRADE] [MONTH_DAYS]
# Defaults:
#   LINES=50000, AVG_NET_PER_TRADE=5, MONTH_DAYS=30

LINES="${1:-50000}"
AVG_NET_PER_TRADE="${2:-5}"
MONTH_DAYS="${3:-30}"
CHAINSTREAM_COST=200

LOGDIR="${HOME}/.pm2/logs"

# Collect all relevant log files, including rotated (.1, .2, ...) and gzipped (.gz)
collect_logs() {
  local base="$1"  # e.g., autosell or sniper
  # include out + error, current and rotated
  ls -1 ${LOGDIR}/${base}-out.log* ${LOGDIR}/${base}-error.log* 2>/dev/null | sort -V || true
}

# Tail the last N lines across *all* files for a program, merging gz/plain
# We cap per-file tail to avoid exploding line counts; we just want a broad sample.
merge_tail() {
  local program="$1"   # autosell | sniper
  local out="$2"       # destination file
  local files
  mapfile -t files < <(collect_logs "$program")
  : > "$out"
  if (( ${#files[@]} == 0 )); then
    return 0
  fi

  # Heuristic: distribute requested LINES across files (favor newer files at the end)
  local nfiles="${#files[@]}"
  local per=$(( (LINES / nfiles) + 1 ))
  (( per < 500 )) && per=500  # ensure some minimum

  for f in "${files[@]}"; do
    if [[ "$f" == *.gz ]]; then
      # gzipped rotated logs
      zgrep -a -h -E '' "$f" 2>/dev/null | tail -n "$per" >> "$out" || true
    else
      tail -n "$per" "$f" >> "$out" || true
    fi
  done
}

err() { echo "[ERR] $*" 1>&2; }

# Ensure at least one of the log families exists
if ! ls -1 "${LOGDIR}/autosell-"*.log* "${LOGDIR}/sniper-"*.log* >/dev/null 2>&1; then
  err "No PM2 logs found under ${LOGDIR}. Is PM2 running?"
  exit 1
fi

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

autofile="${tmpdir}/autosell.merged"
snipfile="${tmpdir}/sniper.merged"

merge_tail "autosell" "$autofile"
merge_tail "sniper"   "$snipfile"

# If both are empty, bail gracefully
if [[ ! -s "$autofile" && ! -s "$snipfile" ]]; then
  err "No log data after merge. (Logs may be too new—try again later.)"
  exit 0
fi

# ---------- Counters (regex buckets) ----------
mint_signals=$(
  # new mints seen by sniper
  grep -Eci '\[mintListener\].*New mint:' "$snipfile" || true
)

wallet_scan_disc=$(
  grep -Eci 'wallet-scan discovered [0-9]+ mints' "$autofile" || true
)

enqueued_untracked=$(
  grep -Eci 'Untracked wallet mint .* (x1|enqueued)|Sell enqueued .* \(untracked\)' "$autofile" || true
)

successful_sells=$(
  # success markers
  grep -Eci '✅ SELL|Sold</b>|Sold via|^.*\bSold\b.*via\b' "$autofile" || true
)

ultra_fail=$(
  grep -Eci 'ULTRA.*Failed to get quotes|Ultra swap attempt failed' "$autofile" || true
)

no_route_hits=$(
  grep -Eci 'NO_ROUTE|NO_ROUTES_FOUND|Could not find any route|not tradable' "$autofile" || true
)

cool429_hits=$(
  grep -Eci '429 cooldown|\[RATE\].*429|Too many requests' "$autofile" || true
)

impact_block=$(
  grep -Eci 'impact.*too high|NO_ROUTE_IMPACT' "$autofile" || true
)

fastlane_quotes=$(
  grep -Eci '\[FASTLANE\] quote ok' "$autofile" || true
)

jup_swaps=$(
  grep -Eci 'SELL \(Jupiter\)|SELL \(Fastlane/Jupiter\)' "$autofile" || true
)

# ---------- Simple conversion + “missed” estimate ----------
opportunities=$(( enqueued_untracked + fastlane_quotes ))
(( opportunities < successful_sells )) && opportunities="$successful_sells"

missed=$(( opportunities - successful_sells ))
(( missed < 0 )) && missed=0

conv="0.0"
if (( opportunities > 0 )); then
  conv=$(awk -v s="$successful_sells" -v o="$opportunities" 'BEGIN { printf("%.2f", (s*100.0)/o) }')
fi

# ---------- Profit / ROI ----------
# Rough “days covered” heuristic: count heartbeats in merged autosell logs
heartbeats=$(grep -Eci 'loop alive|loop alive —' "$autofile" || true)
approx_days="1"
if (( heartbeats < 30 )); then
  approx_days="0.3"
fi

# Estimated extra profit if infra turns some “missed” into successes.
# Conservative: assume infra lets you win back 50% of missed.
recovered=$(awk -v m="$missed" 'BEGIN { printf("%d", int(m*0.5)) }')
added_profit_day=$(awk -v r="$recovered" -v p="$AVG_NET_PER_TRADE" -v d="$approx_days" 'BEGIN { printf("%.2f", (r * p)/d) }')
added_profit_month=$(awk -v day="$added_profit_day" -v md="$MONTH_DAYS" 'BEGIN { printf("%.2f", (day * md)) }')
net_month=$(awk -v add="$added_profit_month" -v cost="$CHAINSTREAM_COST" 'BEGIN { printf("%.2f", (add - cost)) }')

# Scenario if you typically net ~$25 per filled trade
added_profit_month_25=$(awk -v r="$recovered" -v md="$MONTH_DAYS" -v d="$approx_days" 'BEGIN { printf("%.2f", (r*25)/d*md) }')
net_month_25=$(awk -v add="$added_profit_month_25" -v cost="$CHAINSTREAM_COST" 'BEGIN { printf("%.2f", (add - cost)) }')

# ---------- Report ----------
echo "================ Solana Sniper Bot — Log ROI Analyzer ================"
echo "Scan window        : last ~${LINES} lines per file across current + rotated logs"
echo "Avg net/trade (USD): \$${AVG_NET_PER_TRADE}       Month days: ${MONTH_DAYS}"
echo
printf "Mint signals (sniper)      : %6d\n" "${mint_signals}"
printf "Wallet scans (autosell)    : %6d\n" "${wallet_scan_disc}"
printf "Enqueued untracked sells   : %6d\n" "${enqueued_untracked}"
printf "Fastlane quotes (JUP ok)   : %6d\n" "${fastlane_quotes}"
printf "Successful sells           : %6d\n" "${successful_sells}"
printf "Jupiter swaps (incl FL)    : %6d\n" "${jup_swaps}"
printf "Ultra failures             : %6d\n" "${ultra_fail}"
printf "NO_ROUTE / backoffs        : %6d\n" "${no_route_hits}"
printf "429 cooldowns              : %6d\n" "${cool429_hits}"
printf "Impact blocks              : %6d\n" "${impact_block}"
echo
printf "Opportunities (est)        : %6d\n" "${opportunities}"
printf "Missed vs sold (est)       : %6d\n" "${missed}"
printf "Conversion rate (est)      : %6s %%\n" "${conv}"
echo
echo "—— ROI (conservative: recover 50% of missed) ——"
printf "Added profit / day (est)   : \$%s\n" "${added_profit_day}"
printf "Added profit / month (est) : \$%s\n" "${added_profit_month}"
printf "Net after \$%d/mo cost      : \$%s\n" "${CHAINSTREAM_COST}" "${net_month}"
echo
echo "—— If you scale entries (avg net/trade ≈ \$25) ——"
printf "Added profit / month (est) : \$%s\n" "${added_profit_month_25}"
printf "Net after \$%d/mo cost      : \$%s\n" "${CHAINSTREAM_COST}" "${net_month_25}"
echo "======================================================================="
