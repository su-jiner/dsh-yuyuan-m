#!/bin/sh
# 生成 Host 插件三平台发布包（macOS / Linux / Windows）+ 通用安装包
# 产物在 dist/release/ ，可直接上传 GitHub Release。
set -eu
cd "$(dirname "$0")/.."
ROOT=$(pwd)
VERSION=$(python3 -c "import json;print(json.load(open('package.json'))['version'])")
NAME=dsh-yuyuan-m
DIST="$ROOT/dist"
STAGE="$DIST/stage"
OUT="$DIST/release"

rm -rf "$STAGE" "$OUT"
mkdir -p "$STAGE" "$OUT"

TGZ="$ROOT/$NAME-$VERSION.tgz"
[ -f "$TGZ" ] || { echo "缺少 $TGZ，请先执行 npm pack" >&2; exit 1; }

write_manifest() {
  platform=$1
  cat > "$STAGE/manifest.json" <<EOF
{
  "name": "$NAME",
  "displayName": "dsh-yuyuan-m",
  "logo": "logo.png",
  "version": "$VERSION",
  "platform": "$platform",
  "package": "$NAME-$VERSION.tgz",
  "installers": ["install.sh", "install.ps1", "install.cmd"],
  "requires": {"dshEngine": ">=0.1.0"},
  "installedAs": "DeepSeek Harness 插件（profile: desktop / web）"
}
EOF
}

checksums() {
  python3 - "$STAGE" <<'PY'
import hashlib, os, sys
root = sys.argv[1]
lines = []
for base, _, files in os.walk(root):
    for f in sorted(files):
        if f == "SHA256SUMS":
            continue
        p = os.path.join(base, f)
        rel = os.path.relpath(p, root).replace(os.sep, "/")
        lines.append(hashlib.sha256(open(p, "rb").read()).hexdigest() + "  " + rel)
open(os.path.join(root, "SHA256SUMS"), "w").write("\n".join(sorted(lines)) + "\n")
PY
}

stage_common() {
  cp "$TGZ" "$STAGE/"
  cp installer/install.sh installer/install.ps1 installer/install.cmd installer/README-INSTALL.md installer/logo.png "$STAGE/"
  chmod +x "$STAGE/install.sh"
}

# macOS
rm -rf "$STAGE"/*; stage_common; write_manifest macos; checksums
tar -C "$STAGE" -czf "$OUT/$NAME-$VERSION-macos.tar.gz" .

# Linux
rm -rf "$STAGE"/*; stage_common; write_manifest linux; checksums
tar -C "$STAGE" -czf "$OUT/$NAME-$VERSION-linux.tar.gz" .

# Windows
rm -rf "$STAGE"/*; stage_common; write_manifest windows; checksums
( cd "$STAGE" && zip -qr "$OUT/$NAME-$VERSION-windows.zip" . )

# 通用安装包（三平台脚本 + 插件包，一个压缩包走天下）
rm -rf "$STAGE"/*; stage_common; write_manifest universal; checksums
( cd "$STAGE" && zip -qr "$OUT/$NAME-$VERSION-universal.zip" . )

rm -rf "$STAGE"
echo "已生成:"
ls -lh "$OUT"
