#!/usr/bin/env bash
# Fails if the Vite production bundle still contains a client Gemini key or a direct Gemini API call.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"

if [[ ! -d "$DIST" ]]; then
  echo "dist/ is missing. Run npm run build first." >&2
  exit 1
fi

# Firestore's client SDK sets x-goog-api-key itself for the public web API key.
# That header is not a Gemini secret, so it is intentionally not part of this pattern.
PATTERN='VITE_GEMINI|generativelanguage\.googleapis\.com|v1beta/decisions|CLEAN_GREYSTONES_GEMINI_API_KEY|GEMINI_API_KEY'

if grep -R -E -n -i "$PATTERN" "$DIST"; then
  echo "ERROR: production dist contains Gemini key material or a direct Gemini API call." >&2
  exit 1
fi

echo "dist has no Gemini client key material."
