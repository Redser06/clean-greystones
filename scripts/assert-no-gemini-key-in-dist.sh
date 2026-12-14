#!/usr/bin/env bash
# Fails if the Vite production bundle contains a Gemini client key, a direct Gemini
# API call, a whole import.meta.env object, or any VITE_ name this app does not read.
# Prints names and filenames only. Never prints a matching line, which could be a key.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"

if [[ ! -d "$DIST" ]]; then
  echo "dist/ is missing. Run npm run build first." >&2
  exit 1
fi

fail=0

# Firestore's client SDK sets x-goog-api-key for the public web API key.
# That header is not a Gemini secret, so it is not part of this pattern.
PATTERN='VITE_GEMINI|generativelanguage\.googleapis\.com|v1beta/decisions|CLEAN_GREYSTONES_GEMINI_API_KEY|GEMINI_API_KEY|VITE_ENV_CANARY|must-not-appear-in-bundle'

gemini_files="$(grep -R -E -l -i "$PATTERN" "$DIST" || true)"
if [[ -n "$gemini_files" ]]; then
  echo "ERROR: production dist contains Gemini key material, a direct Gemini API call, or the env canary." >&2
  printf '%s\n' "$gemini_files" >&2
  fail=1
fi

# Vite serializes a bare import.meta.env as an object whose keys include "BASE_URL".
# Static import.meta.env.VITE_X / import.meta.env.PROD do not emit that object.
whole_env_files="$(grep -R -E -l '"BASE_URL":' "$DIST" || true)"
if [[ -n "$whole_env_files" ]]; then
  echo "ERROR: production dist contains a whole import.meta.env object." >&2
  printf '%s\n' "$whole_env_files" >&2
  fail=1
fi

allowed='
VITE_ADMIN_EMAILS
VITE_FIREBASE_API_KEY
VITE_FIREBASE_APP_ID
VITE_FIREBASE_AUTH_DOMAIN
VITE_FIREBASE_MESSAGING_SENDER_ID
VITE_FIREBASE_PROJECT_ID
VITE_FIREBASE_STORAGE_BUCKET
'

unexpected=""
while IFS= read -r name; do
  [[ -z "$name" ]] && continue
  if ! grep -qx "$name" <<< "$allowed"; then
    unexpected+="$name"$'\n'
  fi
done < <(grep -R -o -E 'VITE_[A-Z0-9_]+' "$DIST" | sed 's/.*://' | sort -u)

if [[ -n "$unexpected" ]]; then
  echo "ERROR: production dist contains unexpected VITE_ names:" >&2
  printf '%s' "$unexpected" >&2
  fail=1
fi

if [[ "$fail" -ne 0 ]]; then
  exit 1
fi

echo "dist has no Gemini client key material, no whole env object, and no unexpected VITE_ names."
