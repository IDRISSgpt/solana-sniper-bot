#!/usr/bin/env bash
# scripts/retry-mint.sh
# Bundle: show+clear backoff, de-dupe queue for M, enqueue one sell, verify, and (optionally) watch logs

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

QUEUE_FILE="data/sellQueue.json"
NOTTRAD_FILE="data/notTradable.json"

FRACTION="1"
REASON="retry-manual"
WATCH=1
SKIP_CLEAR=0
SKIP_DEDUPE=0
ENQUEUE_ONLY=0

usage() {
  cat <<EOF
Usage: $(basename "$0") <MINT> [options]

Options:
  --fraction N        Fraction to sell (default: 1)
  --reason STR        Reason tag for queue (default: retry-manual)
  --watch / --no-watch
                      Stream autosell logs filtered to the mint (default: --watch)
  --skip-clear        Don't clear NOT_TRADABLE backoff
  --skip-dedupe       Don't de-dupe/reorder existing queue entries for this mint
  --enqueue-only      Only enqueue (skip backoff/queue maintenance)
  -h, --help          Show this help
EOF
}

need() { command -v "$1" >/dev/null 2>&1 || { echo "Missing dependency: $1" >&2; exit 1; }; }

# Parse args
MINT="${1-}"
if [[ -z "${MINT}" || "${MINT}" == "-h" || "${MINT}" == "--help" ]]; then
  usage; exit 1
fi
shift || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --fraction) FRACTION="${2:-1}"; shift 2 ;;
    --reason) REASON="${2:-retry-manual}"; shift 2 ;;
    --watch) WATCH=1; shift ;;
    --no-watch) WATCH=0; shift ;;
    --skip-clear) SKIP_CLEAR=1; shift ;;
    --skip-dedupe) SKIP_DEDUPE=1; shift ;;
    --enqueue-only) ENQUEUE_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

# Deps
need jq
need node
if [[ "$WATCH" -eq 1 ]]; then need pm2; fi

# Helpers
ensure_json() {
  local f="$1" init="$2"
  if [[ ! -f "$f" || ! -s "$f" ]]; then
    echo "$init" > "$f"
  fi
}

human_ts() {
  local ms="$1" s=$((ms/1000))
  if date -d @"$s" '+%Y-%m-%dT%H:%M:%S%z' >/dev/null 2>&1; then
    date -d @"$s" '+%Y-%m-%dT%H:%M:%S%z'
  elif date -r "$s" '+%Y-%m-%dT%H:%M:%S%z' >/dev/null 2>&1; then
    date -r "$s" '+%Y-%m-%dT%H:%M:%S%z'
  else
    echo "$ms"
  fi
}

show_backoff() {
  local ts
  ts="$(jq -r --arg M "$MINT" '.[$M] // 0' "$NOTTRAD_FILE")"
  if [[ "$ts" =~ ^[0-9]+$ && "$ts" -gt 0 ]]; then
    echo "[info] Backoff for $MINT until: $(human_ts "$ts") (ms=$ts)"
  else
    echo "[info] No backoff for $MINT"
  fi
}

clear_backoff() {
  echo "[step] Clearing backoff for $MINT in $NOTTRAD_FILE"
  local tmp; tmp="$(mktemp)"
  jq --arg M "$MINT" 'del(.[$M])' "$NOTTRAD_FILE" > "$tmp" && mv "$tmp" "$NOTTRAD_FILE"
}

dedupe_queue_for_mint() {
  echo "[step] De-duping and moving newest $MINT entry to end of $QUEUE_FILE"
  local tmp; tmp="$(mktemp)"
  jq --arg M "$MINT" '(
    . as $q
    | ($q | map(select(.mint != $M)))                                   # keep others, preserve order
      + ($q | map(select(.mint == $M))                                   # take newest for M (if any)
          | sort_by(.ts)
          | if length>0 then [.[-1]] else [] end)
  )' "$QUEUE_FILE" > "$tmp" && mv "$tmp" "$QUEUE_FILE"
}

enqueue_one() {
  echo "[step] Enqueueing sell: mint=$MINT fraction=$FRACTION reason=$REASON"
  M="$MINT" FRACTION="$FRACTION" REASON="$REASON" node -e '
    import("./bot/daemons/autoSellDaemon.mjs").then(({ enqueueSell }) => {
      const m = process.env.M;
      const f = Number(process.env.FRACTION || "1");
      const r = process.env.REASON || "retry-manual";
      if (!m) throw new Error("Missing MINT");
      return enqueueSell(m, f, r);
    }).catch(e => { console.error(e); process.exit(1); });
  '
}

verify_queue() {
  echo "[check] Entries for $MINT currently in queue:"
  jq --arg M "$MINT" '[ .[] | select(.mint==$M) ]' "$QUEUE_FILE"
}

watch_logs() {
  echo "[watch] Filtering autosell logs for mint $MINT (plus key markers)… (Ctrl-C to stop)"
  local pattern="$MINT|exec wallet|balance-scan|chosen TA|Ultra|NO_ROUTE|NOT_TRADABLE|backoff"
  # Show a little history, then follow
  pm2 logs autosell --lines 200 | grep -E -n "$pattern" || true
  pm2 logs autosell | grep -E -n "$pattern" || true
}

# Ensure files exist with sane defaults
ensure_json "$NOTTRAD_FILE" '{}'
ensure_json "$QUEUE_FILE" '[]'

echo "[info] Repo root: $ROOT"
echo "[info] Mint: $MINT"

if [[ "$ENQUEUE_ONLY" -eq 0 ]]; then
  show_backoff
  if [[ "$SKIP_CLEAR" -eq 0 ]]; then clear_backoff; fi
  if [[ "$SKIP_DEDUPE" -eq 0 ]]; then dedupe_queue_for_mint; fi
fi

enqueue_one
verify_queue

if [[ "$WATCH" -eq 1 ]]; then
  watch_logs
else
  echo "[done] Enqueued. Use '--watch' to stream autosell logs."
fi
