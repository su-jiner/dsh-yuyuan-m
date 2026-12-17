#!/bin/sh
# dsh-yuyuan-m 插件 —— DeepSeek Harness 一键安装程序（macOS / Linux）
# 用法:
#   ./install.sh                    # 装到 desktop profile（不存在则 web）
#   ./install.sh --profile web      # 指定 profile
#   ./install.sh --with-setup       # 安装后立即执行移动访问初始化
#   DSH_BIN=/path/to/dsh ./install.sh
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
PKG_NAME="dsh-yuyuan-m"
PROFILE=""
WITH_SETUP=0
PKG=""

usage() {
  sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE=${2:-}; shift 2 ;;
    --package) PKG=${2:-}; shift 2 ;;
    --with-setup) WITH_SETUP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage; exit 2 ;;
  esac
done

say() { printf '\033[36m[Metasteer]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[Metasteer] 安装失败:\033[0m %s\n' "$*" >&2; exit 1; }

# ---------- 1. 找安装包 ----------
if [ -z "$PKG" ]; then
  for f in "$HERE"/${PKG_NAME}-*.tgz "$HERE"/*.tgz; do
    [ -f "$f" ] && PKG=$f && break
  done
fi
[ -n "$PKG" ] && [ -f "$PKG" ] || die "未找到 .tgz 安装包（可与 install.sh 放在同一目录，或用 --package 指定）"
PKG=$(CDPATH= cd -- "$(dirname -- "$PKG")" && pwd -P)/$(basename -- "$PKG")

# ---------- 2. 找 DeepSeek Harness 的 dsh ----------
find_dsh() {
  if [ -n "${DSH_BIN:-}" ] && [ -x "${DSH_BIN}" ]; then echo "$DSH_BIN"; return; fi
  if command -v dsh >/dev/null 2>&1; then command -v dsh; return; fi
  for p in \
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
    "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
    "/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh" \
    "/opt/deepseek-harness/resources/runtime/cli/bin/dsh" \
    "/usr/lib/deepseek-harness/resources/runtime/cli/bin/dsh" \
    "/usr/share/deepseek-harness/resources/runtime/cli/bin/dsh" \
    "$HOME/.local/share/deepseek-harness/resources/runtime/cli/bin/dsh" \
    "$HOME/.local/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh"
  do
    [ -x "$p" ] && { echo "$p"; return; }
  done
  # AppImage / 便携解包目录：在常见位置浅层查找
  for root in "$HOME/Applications" "$HOME/.local" "/opt"; do
    [ -d "$root" ] || continue
    hit=$(find "$root" -maxdepth 6 -type f -path "*/runtime/cli/bin/dsh" 2>/dev/null | head -n 1 || true)
    [ -n "$hit" ] && { echo "$hit"; return; }
  done
}
DSH=$(find_dsh || true)
[ -n "$DSH" ] || die "没有找到 DeepSeek Harness 的 dsh 命令。请先安装 DeepSeek Harness，或用 DSH_BIN=/path/to/dsh 指定。"

# ---------- 3. 选 profile ----------
DSH_HOME=${DSH_HOME:-$HOME/.dsh}
if [ -z "$PROFILE" ]; then
  if [ -d "$DSH_HOME/profiles/desktop" ]; then PROFILE=desktop; else PROFILE=web; fi
fi

say "dsh      : $DSH"
say "profile  : $PROFILE"
say "安装包   : $(basename "$PKG")"

# ---------- 4. 安装 ----------
# 0.2 起包名由 yuyuan-host 改为 dsh-yuyuan-m。所有旧包注册同一套网关，
# 同时存在会重复监听端口；先摘掉旧包（不存在时 pnpm 报错可忽略）。
for old in dsh-mobile-apple yuyuan-host; do
  if "$DSH" plugin --profile "$PROFILE" why "$old" >/dev/null 2>&1; then
    say "检测到旧版 ${old}，正在卸载……"
    "$DSH" plugin --profile "$PROFILE" remove "$old" >/dev/null 2>&1 \
      || say "旧版卸载未完成，请稍后手动执行: dsh plugin --profile $PROFILE remove $old"
  fi
done
if ! "$DSH" plugin --profile "$PROFILE" add "file:$PKG"; then
  die "插件安装命令执行失败，请检查网络或用 DeepSeek Harness 的插件页面手动安装。"
fi

say "已安装 $(basename "$PKG") 到 profile \"${PROFILE}\"。"

# ---------- 5. 可选初始化 ----------
if [ "$WITH_SETUP" = "1" ]; then
  say "执行移动访问初始化（可能请求防火墙权限）……"
  "$DSH" plugin --profile "$PROFILE" exec "$PKG_NAME" setup || say "初始化未完成，可在插件面板中重试。"
fi

cat <<EOF

完成。请完全退出并重新打开 DeepSeek Harness，使插件生效。
${WITH_SETUP:+如需修改地址/端口，重新运行: dsh plugin --profile $PROFILE exec $PKG_NAME setup --help}
EOF
