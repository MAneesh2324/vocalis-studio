#!/bin/zsh
# One-command setup for Vocalis Studio.
#   ./setup.sh            → core app (free neural English voices + cloud voices)
#   ./setup.sh --all      → also the free local engines: Expressive (Chatterbox), Indian voices (Parler + IndicF5)
set -e
cd "$(dirname "$0")"
need() { command -v "$1" >/dev/null 2>&1 || { echo "❌ $1 not found. $2"; exit 1; }; }
need node "Install Node.js 18+ from nodejs.org (or: brew install node)"
need ffmpeg "Install ffmpeg (macOS: brew install ffmpeg)"
echo "→ Installing app dependencies…"; npm install --no-fund --no-audit
if [[ "$1" == "--all" ]]; then
  need uv "Install uv (macOS: brew install uv, or see docs.astral.sh/uv)"
  echo "→ Expressive engine (Chatterbox)…";        ./scripts/setup-chatterbox.sh
  echo "→ Indian-language voices (Parler/MMS)…";  ./scripts/setup-indic.sh
  echo "→ Natural Indian voices (IndicF5)…";      ./scripts/setup-indicf5.sh
fi
echo ""
echo "✅ Done. Start it with:  npm start   → then open http://localhost:5173"
