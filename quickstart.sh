#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=========================================================="
echo "  gemini-pool-mcp 一键傻瓜式安装与配置 (macOS / Linux)"
echo "=========================================================="
echo ""

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js (>= 20)！请先安装: https://nodejs.org/"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[准备 1/2] 首次运行，正在自动安装依赖..."
  npm install
fi

echo "[准备 2/2] 正在同步编译最新代码..."
npm run build

echo ""
node dist/index.js quickstart "$@"
