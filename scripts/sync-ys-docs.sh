#!/usr/bin/env bash
# 把仓库 docs/ 里随包发布的文档拷进 packages/server/ys/docs（虚拟主机 ys 的 /docs，docs/model/ys-home.md §7）。
# 拷的是 README、部署指南与整个 model/；work、archive 等过程性文档不随包。产物不入库，pack.sh 与 preview.sh 构建前各跑一次。
#
# 用法：scripts/sync-ys-docs.sh
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$REPO/packages/server/ys/docs"

rm -rf "$DEST"
mkdir -p "$DEST"
cp "$REPO/docs/README.md" "$REPO/docs/deployment.md" "$REPO/docs/deployment.en.md" "$DEST/"
cp -R "$REPO/docs/model" "$DEST/model"
[[ -f "$DEST/model/ys-home.md" ]] || { echo "sync-ys-docs 失败：$DEST/model 里缺文档" >&2; exit 1; }
