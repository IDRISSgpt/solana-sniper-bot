#!/usr/bin/env bash
set -euo pipefail
LIST="${1:-data/archive_candidates.txt}"
[ -f "$LIST" ] || { echo "List not found: $LIST" >&2; exit 1; }
while IFS= read -r F; do
  [ -z "$F" ] && continue
  [ -e "$F" ] || { echo "skip (missing): $F"; continue; }
  DEST="archive/$F"
  mkdir -p "$(dirname "$DEST")"
  if git ls-files --error-unmatch "$F" >/dev/null 2>&1; then
    git mv "$F" "$DEST"
  else
    mv "$F" "$DEST"
    git add "$DEST" || true
  fi
  echo "moved: $F -> $DEST"
done < "$LIST"
