# 发布与安装

Host 插件以 npm 包 + 三平台发布包的形式发布，当前版本 **0.0.4**。

## 公开下载（无需登录）

发布产物放在公开下载库，可直接匿名下载：

- 下载页：<https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4>
- 源码库（私有）：<https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>

| 文件 | 用途 |
|---|---|
| `dsh-mobile-apple-0.0.4-macos.tar.gz` | macOS 安装包（含一键脚本与 `.tgz`） |
| `dsh-mobile-apple-0.0.4-linux.tar.gz` | Linux 安装包 |
| `dsh-mobile-apple-0.0.4-windows.zip` | Windows 安装包（双击 `install.cmd`） |
| `dsh-mobile-apple-0.0.4-universal.zip` | 通用安装包，三平台脚本齐全 |

每个包内含 `manifest.json`、`SHA256SUMS`、`README-INSTALL.md` 和插件包本体。

## 一键安装

```sh
# macOS / Linux
tar -xzf dsh-mobile-apple-0.0.4-macos.tar.gz
cd dsh-mobile-apple-0.0.4-macos && ./install.sh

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

产物在 `dist/release/`。

## 发布流程

1. `npm run check:version` 确认 `package.json` 与发布版本一致。
2. `npm test`，当前基线 8 项测试全部通过。
3. `npm pack` 后执行 `sh installer/build-release.sh`。
4. 把四个产物上传到公开下载库 `Sujiner/metasteer-downloads` 的 `v<ver>` Release。
5. 下载 Release 中各文件，逐个比对 `SHA256SUMS`；再用匿名请求确认四个链接均返回 200。

发布前会校验版本一致性；`package.json` 的 `engines.node` 决定运行要求，DSH 兼容性以实测版本为准（当前 `0.2.1-rc.5`）。

## 校验下载

```sh
curl -L -o pkg.tar.gz \
  https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4/downloads/dsh-mobile-apple-0.0.4-macos.tar.gz
shasum -a 256 pkg.tar.gz
```

包内 `SHA256SUMS` 记录同一版本所有文件的哈希，可直接 `shasum -a 256 -c SHA256SUMS`。
