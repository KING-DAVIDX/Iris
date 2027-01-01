#!/usr/bin/env bash
set -euo pipefail
command -v bun >/dev/null || { echo "Installing Bun..."; curl -fsSL https://bun.sh/install | bash; export PATH="$HOME/.bun/bin:$PATH"; }
bun install
[ -f .env ] || cp .env.example .env
for f in SOUL USER AGENTS MEMORY; do [ -f "workspace/$f.md" ] || cp "workspace/$f.example.md" "workspace/$f.md" 2>/dev/null || true; done
echo "✅ Iris installed. Edit .env (OWNER_NUMBER), then: bun start  (scan QR: WhatsApp > Linked devices)"
