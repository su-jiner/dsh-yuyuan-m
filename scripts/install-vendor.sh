#!/bin/bash
# 将 vendor/ 内的模块源码安装到当前 DSH profile（仅缺失时安装，不覆盖用户已有版本）。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/desktop}"
NM="$PROFILE/node_modules"

install_one() {
  local src="$1" dest="$2" label="$3"
  if [ -d "$dest" ]; then
    echo "  已存在，跳过：$label"
    return
  fi
  mkdir -p "$(dirname "$dest")"
  cp -R "$src" "$dest"
  echo "  已安装：$label → $dest"
}

echo "安装 vendored 模块到 $PROFILE"
install_one "$ROOT/vendor/dsh-agent-teams" "$NM/@nanmicoder/dsh-agent-teams" "dsh-agent-teams 0.1.28"
install_one "$ROOT/vendor/dsh-context"     "$NM/dsh-context"             "dsh-context 0.78.2"
echo "完成。请完全退出并重启 DeepSeek Harness 以加载模块。"
