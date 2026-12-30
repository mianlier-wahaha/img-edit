#!/usr/bin/env bash
# 图改匠 · 本地启动脚本（默认只起服务，不抢前台；加 --open 才自动开浏览器）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-8765}"
cd "$ROOT"

if [ ! -x .venv/bin/python ]; then
  echo "[图改匠] 首次运行：创建 venv 并安装依赖…"
  python3 -m venv .venv
  .venv/bin/pip install -q -i https://pypi.tuna.tsinghua.edu.cn/simple -r server/requirements.txt
fi

if [ "${1:-}" = "--open" ]; then
  ( sleep 1.5; open "http://127.0.0.1:${PORT}/" >/dev/null 2>&1 || true ) &
fi

echo "[图改匠] http://127.0.0.1:${PORT}/  （Ctrl-C 停止）"
exec .venv/bin/python -m uvicorn server.app:app --host 127.0.0.1 --port "$PORT"
