#!/usr/bin/env bash
# One-click launcher: pnpm workspace + Studio build + KEMO host.
set -euo pipefail
cd "$(dirname "$0")"

echo "============================================"
echo "  KEMO-FLOW-HEAVY"
echo "============================================"

if [ ! -d apps/studio/node_modules ]; then
  echo "[1/3] 安装前端依赖 ..."
  pnpm install
else
  echo "[1/3] 复用已有前端依赖"
fi

if [ ! -f apps/studio/dist/index.html ]; then
  echo "[2/3] 构建 Studio 前端 ..."
  pnpm --filter @kemo/studio build
else
  echo "[2/3] 复用已有 apps/studio/dist"
fi

echo "[3/3] 启动宿主： http://127.0.0.1:8790"
exec cargo run -p kemo-cli -- serve --repo-root . --data-dir data-kemo --port 8790
