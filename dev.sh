#!/usr/bin/env bash
# Development mode: Rust host (8790) + Vite dev server (5173, proxies /api to 8790).
set -euo pipefail
cd "$(dirname "$0")"

cleanup() {
  [ -n "${HOST_PID:-}" ] && kill "$HOST_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

cargo run -p kemo-cli -- serve --repo-root . --data-dir data-kemo --port 8790 &
HOST_PID=$!

echo "Studio: http://localhost:5173   宿主 API: http://127.0.0.1:8790"
exec pnpm --filter @kemo/studio dev
