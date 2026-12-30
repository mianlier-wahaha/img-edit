#!/usr/bin/env bash
# 下载可选模型：MI-GAN inpainting pipeline（约 28 MB）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/models"
OUT="$ROOT/models/migan-pipeline-v2.onnx"
if [ -f "$OUT" ]; then echo "已存在: $OUT"; exit 0; fi
URL="${MIGAN_URL:-https://hf-mirror.com/anyisalin/migan-onnx/resolve/main/onnx/migan_pipeline.onnx}"
echo "下载 $URL"
curl -fL --retry 2 "$URL" -o "$OUT"
echo "已下载: $OUT ($(wc -c < "$OUT") bytes)"
