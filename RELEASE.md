# 发布与安装

Host 插件以 npm 包 + 三平台发布包的形式发布。当前版本见 `package.json`。

## 发布产物

运行 `sh installer/build-release.sh` 生成（需先 `npm pack`）：

| 文件 | 用途 |
|---|---|
| `dsh-mobile-apple-<ver>-macos.tar.gz` | macOS 安装包（含一键脚本与 `.tgz`） |
| `dsh-mobile-apple-<ver>-linux.tar.gz` | Linux 安装包 |
| `dsh-mobile-apple-<ver>-windows.zip` | Windows 安装包（双击 `install.cmd`） |
| `dsh-mobile-apple-<ver>-universal.zip` | 通用安装包，三平台脚本齐全 |

每个包内含 `manifest.json`、`SHA256SUMS`、`README-INSTALL.md` 和插件包本体。

## 一键安装

```sh
# macOS / Linux
tar -xzf dsh-mobile-apple-<ver>-macos.tar.gz
cd dsh-mobile-apple-<ver>-macos && ./install.sh

# Windows：解压后双击 install.cmd
```

安装脚本自动定位 DeepSeek Harness 的 `dsh`、选择 `desktop`（无则 `web`）profile 并安装；`--with-setup` 可同时完成移动访问初始化。安装后需完全重启 DeepSeek Harness。

## 从源码构建

```sh
npm ci
npm run build
npm pack                 # 生成 dsh-mobile-apple-<ver>.tgz
sh installer/build-release.sh
```

## 版本约束

`engines.dsh` 由 `cordis.patch.yml` / `package.json` 声明；发布前 `npm run check:version` 会校验版本一致性。
